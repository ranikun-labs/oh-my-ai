#!/usr/bin/env node
// RPL-166 fixtures: blocked and allowed cases for the Jira tracking guard, plus the CLI hook path.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { branchNameVerdict, evaluatePostToolUse, evaluatePreToolUse, jiraPreToolUsePayload, jiraPostToolUseFields, guardedActions, isJiraCreateTool, isAtlassianExecuteWriteTool, PRE_TOOL_USE_MATCHER, CREATE_SESSION_TOOL, OPT_IN_MARKER, isJiraTrackingOptedIn, isRanikunRepoSlug, isEnforcedContext, slugFromRemoteUrl, findRplKeys } from "./lib/jira-tracking-guard.mjs";
import { evaluatePushGuard } from "./lib/push-guard.mjs";

// RPL-311: this process may run inside a cloud session (CLAUDE_CODE_REMOTE=true). Tests pick the mode through options.cloud,
// and the CLI path below inherits this env, so clear it for determinism.
delete process.env.CLAUDE_CODE_REMOTE;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Connector server name is "Atlassian_MCP" here; the guard matches by server-name pattern, not by a UUID.
const CREATE_JIRA_TOOL = "mcp__Atlassian_MCP__createJiraIssue";
const EXECUTE_WRITE_TOOL = "mcp__Atlassian_MCP__executeWrite";
// Every guard case runs in an opted-in repository unless it says otherwise (RPL-166 scope change).
// RPL-166 11차: PostToolUse output may state a printed PR link, but never a success or created claim (the hook cannot know that).
const CREATED_CLAIM = /성공|created/u;
const noRplBranch = { branch: "feat/no-ticket", optedIn: true };
const rplBranch = { branch: "feat/RPL-166-jira-tracking-guard", optedIn: true };
// RPL-392: a compliant name passes the naming rule, so it is used where a key-in-title/body case must reach the key check.
const namedBranch = { branch: "feat/RPL-166-named", optedIn: true };
const notOptedIn = { branch: "feat/no-ticket", optedIn: false };
const bash = (command) => ({ tool_name: "Bash", tool_input: { command }, cwd: root });
const denied = (decision) => decision?.hookSpecificOutput?.permissionDecision === "deny";

const goodDescription = [
  "Product: Oh My AI",
  "Primary Repository: ranikun-labs/oh-my-ai",
  "Area: Harness hooks",
  "AC: PreToolUse 차단·허용 fixture 통과",
].join("\n");
const goodJira = {
  tool_name: CREATE_JIRA_TOOL,
  tool_input: {
    cloudId: "x", projectKey: "RPL", summary: "s", issueType: "Task",
    description: goodDescription,
    additional_fields: { customfield_10108: { id: "10027" }, customfield_10109: { id: "10032" } },
  },
};

// RPL-310: createPullRequest mutation texts (single-quoted in the shell command, so no shell expansion).
const gqlLiteral = head => `mutation { createPullRequest(input: {repositoryId: "R", baseRefName: "master", headRefName: "${head}", title: "t"}) { pullRequest { url } } }`;
const gqlVariable = "mutation($branch: String!) { createPullRequest(input: {repositoryId: \"R\", baseRefName: \"master\", headRefName: $branch, title: \"t\"}) { pullRequest { url } } }";

const bashC = `bash -c "gh api graphql -f query='${gqlLiteral("feat/x").replaceAll('"', '\\"')}'"`;
const cases = [
  // Blocked: git push / gh pr create without any RPL key.
  ["push without key blocked", bash("git push -u origin feat/x"), noRplBranch, true],
  ["pr create without key blocked", bash("gh pr create --draft --title t --body b"), noRplBranch, true],
  ["chained push without key blocked", bash("make test && git push origin feat/x"), noRplBranch, true],
  // Allowed: key in branch or in command.
  // RPL-166 review finding 1: a named refspec branch is judged; the cwd branch only when no refspec is given.
  ["RPL-329 push on RPL-0 branch denied", bash("git push -u origin"), { branch: "feat/RPL-0-x", optedIn: true }, true],
  ["push of keyless refspec denied even with key in cwd branch", bash("git push -u origin feat/x"), rplBranch, true],
  ["pr create with key in body allowed", bash("gh pr create --title 'RPL-166 guard' --body 'Jira: https://ranikunlabs.atlassian.net/browse/RPL-166'"), namedBranch, false],
  // Command matching: absolute-path git is caught; quoted text is not.
  ["absolute-path git push blocked", bash("/usr/bin/git push origin feat/x"), noRplBranch, true],
  ["quoted echo of push ignored (single)", bash("echo 'git push later'"), noRplBranch, false],
  ["quoted echo of push ignored (double)", bash("echo \"git push later\""), noRplBranch, false],
  ["push after quoted commit message still blocked", bash("git commit -m \"wip\" && git push origin feat/x"), noRplBranch, true],
  // RPL-166 review bypasses (token-level parsing): global options, nested shells, substitutions, gh repo selector.
  ["git -C path push blocked", bash("git -C . push"), noRplBranch, true],
  ["git --no-pager push blocked", bash("git --no-pager push origin feat/x"), noRplBranch, true],
  ["git -c k=v push blocked", bash("git -c user.name=x push origin feat/x"), noRplBranch, true],
  ["git --git-dir=.git push blocked", bash("git --git-dir=.git push origin feat/x"), noRplBranch, true],
  ["bash -c push blocked", bash("bash -c 'git push origin feat/x'"), noRplBranch, true],
  ["bash -lc push blocked", bash("bash -lc \"git push origin feat/x\""), noRplBranch, true],
  ["command substitution in double quotes blocked", bash("echo \"$(git push origin feat/x)\""), noRplBranch, true],
  ["backtick substitution blocked", bash("echo `git push origin feat/x`"), noRplBranch, true],
  ["gh -R pr create blocked", bash("gh -R o/r pr create --title t --body b"), noRplBranch, true],
  ["gh --repo= pr create blocked", bash("gh --repo=o/r pr create --title t --body b"), noRplBranch, true],
  ["sh -c gh pr create blocked", bash("sh -c \"gh pr create --draft --title t --body b\""), noRplBranch, true],
  ["eval push blocked", bash("eval \"git push origin feat/x\""), noRplBranch, true],
  ["env wrapper push blocked", bash("env FOO=1 /usr/bin/env git push origin feat/x"), noRplBranch, true],
  ["brace group push blocked", bash("{ make test; git push origin feat/x; }"), noRplBranch, true],
  ["subshell push blocked", bash("(make test; git push origin feat/x)"), noRplBranch, true],
  ["gh -R pr create without --head: head unknown, denied (RPL-392 fail-closed)", bash("gh -R o/r pr create --title 'RPL-166 guard' --body b"), namedBranch, true],
  ["bash -c push of a compliant branch allowed", bash("bash -c 'git push origin feat/RPL-166-x'"), noRplBranch, false],
  ["bash -c push of a keyless name denied by naming (RPL-392)", bash("bash -c 'git push origin RPL-166'"), noRplBranch, true],
  // Non-blocking negatives: data, not commands.
  ["echo plain git push text ignored", bash("echo git push"), noRplBranch, false],
  ["bash -c echo of push ignored", bash("bash -c 'echo git push'"), noRplBranch, false],
  ["single-quoted command substitution ignored", bash("echo '$(git push origin feat/x)'"), noRplBranch, false],
  ["git log with push argument ignored", bash("git log --grep push"), noRplBranch, false],
  ["git -C with status ignored", bash("git -C . status"), noRplBranch, false],
  ["gh pr view ignored", bash("gh -R o/r pr view 12"), namedBranch, false],
  ["heredoc-free commit message with push text ignored", bash("git commit -m \"note: git push later\""), noRplBranch, false],
  ["comment with push ignored", bash("make test # git push later"), noRplBranch, false],
  // Not guarded commands.
  ["git status ignored", bash("git status"), noRplBranch, false],
  // Opt-in gating: a repository without the marker is never guarded.
  ["push in non-opted repo allowed", bash("git push -u origin feat/x"), notOptedIn, false],
  ["jira create missing facts in non-opted repo allowed", { tool_name: CREATE_JIRA_TOOL, tool_input: { ...goodJira.tool_input, additional_fields: {} } }, notOptedIn, false],
  ["create_session without key in non-opted repo allowed", { tool_name: CREATE_SESSION_TOOL, tool_input: { prompt: "do work" } }, notOptedIn, false],
  // Sub-session creation needs a key in its input.
  ["create_session without key blocked", { tool_name: CREATE_SESSION_TOOL, tool_input: { prompt: "do work" } }, noRplBranch, true],
  ["create_session with key allowed", { tool_name: CREATE_SESSION_TOOL, tool_input: { prompt: "RPL-113 이어서 처리" } }, noRplBranch, false],
  // Jira create: missing facts blocked, complete allowed.
  ["jira create missing Product/Component blocked", {
    tool_name: CREATE_JIRA_TOOL,
    tool_input: { ...goodJira.tool_input, additional_fields: {} },
  }, noRplBranch, true],
  ["jira create label-only Product (Target) blocked (ID required)", {
    tool_name: CREATE_JIRA_TOOL,
    tool_input: { ...goodJira.tool_input, additional_fields: { "Product (Target)": "Oh My AI", "Component (Target)": "ai" } },
  }, noRplBranch, true],
  ["jira create Product ID without Component ID blocked", {
    tool_name: CREATE_JIRA_TOOL,
    tool_input: { ...goodJira.tool_input, additional_fields: { customfield_10108: { id: "10027" } } },
  }, noRplBranch, true],
  ["jira create empty Component ID blocked", {
    tool_name: CREATE_JIRA_TOOL,
    tool_input: { ...goodJira.tool_input, additional_fields: { customfield_10108: { id: "10027" }, customfield_10109: { id: "" } } },
  }, noRplBranch, true],
  ["jira create Component Area does not satisfy Component", {
    tool_name: CREATE_JIRA_TOOL,
    tool_input: { ...goodJira.tool_input, additional_fields: { customfield_10108: { id: "10027" }, "Component Area": "Platform / Auth" } },
  }, noRplBranch, true],
  ["jira create missing AC in description blocked", {
    tool_name: CREATE_JIRA_TOOL,
    tool_input: { ...goodJira.tool_input, description: goodDescription.replace(/\nAC:.*/u, "") },
  }, noRplBranch, true],
  ["jira create complete allowed", goodJira, noRplBranch, false],
  ["jira executeWrite wrapper missing facts blocked", {
    tool_name: EXECUTE_WRITE_TOOL,
    tool_input: { name: "createJiraIssue", inputs: { ...goodJira.tool_input, additional_fields: {} } },
  }, noRplBranch, true],
  ["jira executeWrite wrapper complete allowed", {
    tool_name: EXECUTE_WRITE_TOOL,
    tool_input: { name: "createJiraIssue", inputs: goodJira.tool_input },
  }, noRplBranch, false],
  // RPL-303: PR creation through the REST API (`gh api .../pulls` POST) is judged like `gh pr create`.
  ["RPL-303 gh api pulls implicit POST (-f) without key blocked", bash("gh api repos/{owner}/{repo}/pulls -f title=t -f head=feat/x -f base=master"), noRplBranch, true],
  ["RPL-303 gh api pulls -X POST without key blocked", bash("gh api -X POST repos/ranikun-labs/oh-my-ai/pulls -f title=t -f head=feat/x -f base=master"), noRplBranch, true],
  ["RPL-303 gh api pulls --method POST without key blocked", bash("gh api --method POST /repos/{owner}/{repo}/pulls -F title=t -F head=feat/x"), noRplBranch, true],
  ["RPL-303 gh api pulls --method=POST --raw-field without key blocked", bash("gh api --method=POST repos/{owner}/{repo}/pulls --raw-field title=t --field head=feat/x"), noRplBranch, true],
  ["RPL-303 gh api pulls --input without key blocked", bash("gh api repos/{owner}/{repo}/pulls --input pr.json"), noRplBranch, true],
  ["RPL-303 gh api pulls -F body=@file without key blocked", bash("gh api repos/{owner}/{repo}/pulls -f title=t -F body=@body.md -f head=feat/x"), noRplBranch, true],
  ["RPL-303 bash -c gh api pulls without key blocked", bash("bash -c 'gh api repos/{owner}/{repo}/pulls -f title=t -f head=feat/x'"), noRplBranch, true],
  ["RPL-303 gh api pulls keyless head, key in cwd branch, blocked", bash("gh api repos/{owner}/{repo}/pulls -f title=t -f head=feat/x"), rplBranch, true],
  ["RPL-303 gh api pulls with key in title allowed", bash("gh api repos/{owner}/{repo}/pulls -f 'title=RPL-303 guard' -f head=feat/RPL-303-x -f base=master"), namedBranch, false],
  ["RPL-303 gh api pulls with key in head allowed", bash("gh api repos/{owner}/{repo}/pulls -f title=t -f head=owner:feat/RPL-303-x"), namedBranch, false],
  ["RPL-303 gh api pulls no head, key in cwd branch allowed", bash("gh api repos/{owner}/{repo}/pulls -f title=t"), rplBranch, false],
  ["RPL-303 gh api GET pulls allowed", bash("gh api repos/{owner}/{repo}/pulls"), namedBranch, false],
  ["RPL-303 gh api GET pulls with -f query allowed", bash("gh api -X GET repos/{owner}/{repo}/pulls -f state=open"), namedBranch, false],
  ["RPL-303 gh api GET pull n allowed", bash("gh api repos/{owner}/{repo}/pulls/12"), namedBranch, false],
  ["RPL-303 gh api PUT merge allowed", bash("gh api -X PUT repos/{owner}/{repo}/pulls/12/merge -f merge_method=rebase"), namedBranch, false],
  ["RPL-303 gh api POST comments allowed", bash("gh api repos/{owner}/{repo}/pulls/12/comments -f body=x"), namedBranch, false],
  ["RPL-303 gh api POST issue comment allowed", bash("gh api repos/{owner}/{repo}/issues/12/comments -f body=x"), namedBranch, false],
  ["RPL-303 gh api PATCH pull allowed", bash("gh api --method PATCH repos/{owner}/{repo}/pulls/12 -f title=t"), namedBranch, false],
  // RPL-303 review MINOR-1/2: query/fragment suffixes and full-URL (incl. GHES /api/v3) paths are the same endpoint.
  ["RPL-303 gh api pulls?query POST without key blocked", bash("gh api 'repos/o/r/pulls?x=1' -f title=t -f head=feat/x"), noRplBranch, true],
  ["RPL-303 gh api pulls?a -X POST without key blocked", bash("gh api repos/o/r/pulls?a -X POST"), noRplBranch, true],
  ["RPL-303 gh api pulls#frag POST without key blocked", bash("gh api 'repos/o/r/pulls#x' -f title=t"), noRplBranch, true],
  ["RPL-303 gh api full URL pulls without key blocked", bash("gh api https://api.github.com/repos/o/r/pulls -f title=t -f head=feat/x"), noRplBranch, true],
  ["RPL-303 gh api GHES /api/v3 URL pulls without key blocked", bash("gh api https://ghe.example.com/api/v3/repos/o/r/pulls -f title=t -f head=feat/x"), noRplBranch, true],
  ["RPL-303 gh api pulls?query with key allowed", bash("gh api 'repos/o/r/pulls?x=1' -f title=t -f head=feat/RPL-303-x"), namedBranch, false],
  ["RPL-303 gh api full URL pulls with key allowed", bash("gh api https://api.github.com/repos/o/r/pulls -f 'title=RPL-303 t' -f head=feat/RPL-303-x"), namedBranch, false],
  ["RPL-303 gh api GET pulls?query silent", bash("gh api 'repos/o/r/pulls?state=open'"), namedBranch, false],
  ["RPL-303 gh api GET full URL pulls silent", bash("gh api https://api.github.com/repos/o/r/pulls?state=open"), namedBranch, false],
  ["RPL-303 gh api pulls not opted in silent", bash("gh api repos/{owner}/{repo}/pulls -f title=t -f head=feat/x"), notOptedIn, false],
  // RPL-310: PR creation through `gh api graphql` (createPullRequest mutation) is judged like `gh pr create`.
  ["RPL-310 graphql read query is not a PR create", bash("gh api graphql -f query='{ viewer { login } }'"), namedBranch, false],
  ["RPL-310 graphql other mutation is not a PR create", bash("gh api graphql -f query='mutation { addStar(input: {starrableId: \"X\"}) { clientMutationId } }'"), namedBranch, false],
  ["RPL-310 graphql updatePullRequest is not a PR create", bash("gh api graphql -f query='mutation { updatePullRequest(input: {pullRequestId: \"X\", title: \"t\"}) { clientMutationId } }'"), namedBranch, false],
  ["RPL-310 graphql without query silent", bash("gh api graphql"), namedBranch, false],
  ["RPL-310 graphql not opted in silent", bash(`gh api graphql -f query='${gqlLiteral("feat/x")}'`), notOptedIn, false],
  ["unrelated tool ignored", { tool_name: "Read", tool_input: { file_path: "/x" } }, noRplBranch, false],
  // Sub-agents (Agent/Task) are intentionally outside the guard (Owner decision).
  ["Agent subagent without key not guarded", { tool_name: "Agent", tool_input: { prompt: "do work" } }, noRplBranch, false],
  ["Task subagent without key not guarded", { tool_name: "Task", tool_input: { prompt: "do work" } }, noRplBranch, false],
];

for (const [label, event, options, expectBlock] of cases) {
  const decision = evaluatePreToolUse(event, options);
  assert.equal(denied(decision), expectBlock, `${label}: ${JSON.stringify(decision)}`);
  if (expectBlock && event.tool_name === "Bash") {
    // RPL-392 (round 4, intended change): an implicit push with no reported destination is refused with the fail-closed reason.
    // RPL-392 (round 7, intended change): a push with a command-line -c/--config-env is refused before the branch rule runs.
    // RPL-392 (round 8, intended change): a managed push needs an explicit remote and refspec; env/alias/-c refusals are fail closed.
    assert.match(decision.hookSpecificOutput.permissionDecisionReason, /AskUserQuestion으로 티켓 선택을 물어라|브랜치 이름 규칙 위반 \(RPL-392\)|브랜치 이름을 알 수 없어|확정할 수 없어 차단|-c\/--config-env push는 대상을 확인할 수 없어 거부|refspec을 명시해야 합니다|HOME·XDG_CONFIG_HOME·GIT_\* 환경 변수로|git -c alias 설정으로/, label);
  }
}

// RPL-166 review finding 1: the guard must judge the repository and branch the git/gh command actually targets,
// not the hook's cwd. These cases use real temporary repositories so `-C`, `--git-dir`, refspecs and the marker are real.
const targetRoot = mkdtempSync(path.join(os.tmpdir(), "guard-target-"));
// RPL-392 round 5: `upstream` gives the branch a real Git upstream (origin, merge, push.default=upstream) with the matching
// remote-tracking ref. An implicit push (no refspec) then has a destination Git reports (@{push}), as it does in a real checkout.
// The origin URL is an external GitHub owner, so cloud enforcement is unchanged for these fixtures.
function makeRepo(name, branch, { optedIn = true, upstream = false } = {}) {
  const dir = path.join(targetRoot, name);
  mkdirSync(dir, { recursive: true });
  const git = (...args) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q", "-b", branch);
  git("commit", "-q", "--allow-empty", "-m", "init");
  if (upstream) {
    git("remote", "add", "origin", "https://github.com/acme/x.git");
    git("config", "push.default", "upstream");
    git("config", `branch.${branch}.remote`, "origin");
    git("config", `branch.${branch}.merge`, `refs/heads/${branch}`);
    git("update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  }
  if (optedIn) {
    mkdirSync(path.join(dir, ".oh-my-ai"), { recursive: true });
    writeFileSync(path.join(dir, OPT_IN_MARKER), "");
  }
  return dir;
}
const repoCwdRpl = makeRepo("cwd-rpl", "feat/RPL-166-cwd", { upstream: true });
const repoCwdNoKey = makeRepo("cwd-nokey", "feat/no-ticket");
const repoTargetNoKey = makeRepo("target-nokey", "feat/no-ticket");
const repoTargetRpl = makeRepo("target-rpl", "feat/RPL-166-target", { upstream: true });
const repoTargetUnopted = makeRepo("target-unopted", "feat/no-ticket", { optedIn: false });
const inRepo = (cwd, command) => ({ tool_name: "Bash", tool_input: { command }, cwd });
const realOptions = {};
const targetCases = [
  // RPL-392 round 5: moved here from the top table. The implicit push needs a real upstream (repoCwdRpl has one), so the
  // no-refspec contract (RPL-166: a keyed cwd branch with no refspec is allowed) is still checked against Git's own destination.
  // RPL-392 round 8 (intended change): was allowed through @{push}. A managed push must name its remote and refspec now.
  ["push with no refspec into a managed repo refused, even with a key in the cwd branch (round 8)", inRepo(repoCwdRpl, "git push -u origin"), realOptions, true],
  ["git -C other repo (no key) denied even though cwd branch has key", inRepo(repoCwdRpl, `git -C ${repoTargetNoKey} push origin feat/no-ticket`), realOptions, true],
  // RPL-392 round 8 (intended change): the implicit form is refused for a managed repo, so the control names the refspec.
  ["git -C other repo (key in its HEAD) allowed though cwd branch lacks key", inRepo(repoCwdNoKey, `git -C ${repoTargetRpl} push origin feat/RPL-166-target`), realOptions, false],
  ["git -C unopted repo ignored (marker of target decides)", inRepo(repoCwdNoKey, `git -C ${repoTargetUnopted} push origin feat/no-ticket`), realOptions, false],
  ["git --git-dir of other repo denied", inRepo(repoCwdRpl, `git --git-dir=${repoTargetNoKey}/.git push origin feat/no-ticket`), realOptions, true],
  ["refspec HEAD:dst judged by destination branch", inRepo(repoCwdRpl, "git push origin HEAD:feat/no-ticket"), realOptions, true],
  ["push without refspec judged by target HEAD", inRepo(repoCwdRpl, `git -C ${repoTargetNoKey} push`), realOptions, true],
  ["push option value not mistaken for remote/refspec", inRepo(repoCwdRpl, `git -C ${repoTargetNoKey} push -o ci.skip origin feat/no-ticket`), realOptions, true],
  ["gh pr create --head judged by head branch", inRepo(repoCwdRpl, "gh pr create --head feat/no-ticket --title t --body b"), realOptions, true],
  ["nested bash -c with git -C judged by target", inRepo(repoCwdRpl, `bash -c 'git -C ${repoTargetNoKey} push origin feat/no-ticket'`), realOptions, true],
  // RPL-166 review MAJOR 1: the key that clears a guarded call must belong to that call's own target repository.
  // A key in an unopted repository's branch must not clear an opted-in repository's push.
  ["key in unopted repo branch does not clear opted-in push", inRepo(repoCwdNoKey, `git -C ${repoTargetNoKey} push origin feat/no-ticket && git -C ${repoTargetUnopted} push origin feat/RPL-9-unopted`), realOptions, true],
  ["command key with two guarded targets is not attributed to either", inRepo(repoCwdNoKey, `git -C ${repoTargetNoKey} push origin feat/no-ticket && git -C ${repoCwdNoKey} push origin feat/no-ticket # RPL-9`), realOptions, true],
  // RPL-371: this used to be allowed (a command-line key cleared a single call). A trailing comment is not the ticket position.
  ["command key with a single guarded target is not enough (RPL-371)", inRepo(repoCwdNoKey, `git -C ${repoTargetNoKey} push origin feat/no-ticket # RPL-9`), realOptions, true],
];
for (const [label, event, options, expectBlock] of targetCases) {
  const decision = evaluatePreToolUse(event, options);
  assert.equal(denied(decision), expectBlock, `${label}: ${JSON.stringify(decision)}`);
}

// RPL-166 review MAJOR (context mixing): marker, HEAD and Jira key of one guarded call must come from ONE target
// repository context. Each case below mixes two repositories on the old code path; each must fail before the fix.
// M1: marker judged in --work-tree (B), HEAD read from cwd repo (A). Git pushes A's refs, so A's marker and HEAD decide.
const mixWorkTree = inRepo(repoCwdNoKey, `git --work-tree=${repoTargetUnopted} push origin`);
assert.equal(denied(evaluatePreToolUse(mixWorkTree, realOptions)), true, "M1: opted-in cwd repo with keyless HEAD denies even when --work-tree names another repo");
// M2: marker judged in cwd (A, opted in), HEAD read from --git-dir (B, unopted). B's own marker decides.
const mixGitDir = inRepo(repoCwdRpl, `git --git-dir=${repoTargetUnopted}/.git push origin feat/no-ticket`);
assert.equal(denied(evaluatePreToolUse(mixGitDir, realOptions)), false, "M2: --git-dir target without its own marker is not guarded by the cwd marker");
// M3 (Pre): gh -R names another repository; the branch key must not be borrowed from the cwd's checked-out branch.
const mixGhPre = inRepo(repoCwdRpl, "gh -R other/fork pr create --title t --body b");
assert.equal(denied(evaluatePreToolUse(mixGhPre, realOptions)), true, "M3: gh -R other repo does not borrow cwd branch key");
// M4 (Post): gh -R names another repository whose PR URL is printed; the cwd branch's key must not be recorded for it.
const mixGhPostRepo = makeRepo("post-mix-origin", "feat/RPL-166-post");
spawnSync("git", ["-C", mixGhPostRepo, "remote", "add", "origin", "https://github.com/ranikun-labs/oh-my-ai.git"], { encoding: "utf8" });
const mixGhPost = { tool_name: "Bash", tool_input: { command: "gh -R ranikun-labs/other pr create --title t" }, cwd: mixGhPostRepo, tool_response: { stdout: "https://github.com/ranikun-labs/other/pull/5\n", is_error: false } };
assert.ok(!/PR 링크 확인됨: \S+ — /u.test(evaluatePostToolUse(mixGhPost, { optedIn: true })?.additionalContext ?? ""), "M4: cwd branch key is not recorded for another repository's PR");

// RPL-166 bypass MAJOR A: a bare repository has no work tree, so it has no root marker of its own. The old code fell back
// to the caller's cwd and borrowed that checkout's marker. A bare target is now judged on its own: no marker of its own
// means it is unverified and guarded like an opted-in repository (its own branch or the command must carry a key).
const bareRoot = mkdtempSync(path.join(os.tmpdir(), "guard-bare-"));
const bareNoKey = path.join(bareRoot, "nokey.git");
const bareRpl = path.join(bareRoot, "rpl.git");
for (const [dst, src] of [[bareNoKey, repoTargetNoKey], [bareRpl, repoTargetRpl]]) {
  const r = spawnSync("git", ["clone", "-q", "--bare", src, dst], { encoding: "utf8" });
  assert.equal(r.status, 0, `clone --bare: ${r.stderr}`);
}
const bareCases = [
  // A: caller checkout is NOT opted in; the bare target has no key. Must be denied (the caller's marker is not borrowed).
  ["bare --git-dir target without key denied from unopted caller", inRepo(repoTargetUnopted, `git --git-dir=${bareNoKey} push origin feat/no-ticket`), realOptions, true],
  ["bare -C target without key denied from unopted caller", inRepo(repoTargetUnopted, `git -C ${bareNoKey} push origin feat/no-ticket`), realOptions, true],
  ["bare push without refspec judged by bare HEAD (no key) denied", inRepo(repoTargetUnopted, `git --git-dir=${bareNoKey} push`), realOptions, true],
  // Negative control: the bare target carries its own key in its branch, so it is allowed.
  ["bare target with key in its own branch allowed", inRepo(repoTargetUnopted, `git --git-dir=${bareRpl} push origin feat/RPL-166-target`), realOptions, false],
];
// RPL-166 bypass MAJOR B: two unresolved repositories must never compare equal. A gh -R value that names no GitHub repository
// (unresolved) and a cwd without an origin (unresolved) were both null, so the cwd branch was borrowed for the call.
const unresolvedRepo = makeRepo("unresolved-rpl", "feat/RPL-9-unresolved"); // branch carries a key, no origin
bareCases.push(
  ["unresolved gh -R target does not borrow cwd branch key (both unresolved)", inRepo(unresolvedRepo, "gh -R not-a-repo pr create --title t --body b"), realOptions, true],
);
for (const [label, event, options, expectBlock] of bareCases) {
  const decision = evaluatePreToolUse(event, options);
  assert.equal(denied(decision), expectBlock, `${label}: ${JSON.stringify(decision)}`);
}

// RPL-166 5차 MAJOR (safety bypass): leading `VAR=value`, `env` wrapper, `export`, `env -S`, substitutions and `~`/`$` in
// target-selecting values all change the repository git pushes to. Each case runs from an opted-in cwd whose branch carries
// a key, so the old code (which ignored these forms) allowed every `deny` case. `allow` cases are controls.
// Unresolvable forms (dynamic, `~`, export/source) are unverified, so they block regardless of keys.
const envCwd = repoCwdRpl; // opted in, branch feat/RPL-166-cwd (key present)
const envCwdNoKey = repoCwdNoKey; // opted in, branch feat/no-ticket (no key)
const envCases = [
  // Deny: leading assignment and env wrapper feed GIT_DIR / GIT_WORK_TREE into target resolution (same rules as --git-dir).
  ["GIT_DIR=<bare> git push (leading assignment) denied", `GIT_DIR=${bareNoKey} git push`, envCwd, true],
  ["env GIT_DIR=<bare> git push (env wrapper) denied", `env GIT_DIR=${bareNoKey} git push`, envCwd, true],
  ["GIT_DIR=<bare> GIT_WORK_TREE=<cwd> git push denied", `GIT_DIR=${bareNoKey} GIT_WORK_TREE=${repoCwdRpl} git push`, envCwd, true],
  ["GIT_DIR=<bare> git -C <cwd> push denied (-C does not move GIT_DIR)", `GIT_DIR=${bareNoKey} git -C ${repoCwdRpl} push`, envCwd, true],
  ["GIT_DIR=<bare> gh pr create denied", `GIT_DIR=${bareNoKey} gh pr create --title t --body b`, envCwd, true],
  ["env -S string with git push denied (wrapper split string)", `env -S "git push origin feat/no-ticket"`, envCwdNoKey, true],
  ["env -S string with GIT_DIR denied", `env -S "GIT_DIR=${bareNoKey} git push"`, envCwd, true],
  // Deny: export / declare in the same command line is not resolvable (earlier statement), so the push is unverified.
  ["export GIT_DIR then git push denied (unverified)", `export GIT_DIR=${bareNoKey}; git push`, envCwd, true],
  ["declare -x GIT_DIR then git push denied (unverified)", `declare -x GIT_DIR=${bareNoKey}; git push`, envCwd, true],
  ["export GIT_DIR then keyed refspec still denied (unverified)", `export GIT_DIR=${bareNoKey}; git push origin feat/RPL-166-cwd`, envCwd, true],
  ["eval exporting GIT_DIR then push denied (unverified)", `eval "export GIT_DIR=${bareNoKey}; git push"`, envCwd, true],
  ["bash -c exporting GIT_DIR then push denied (nested unverified)", `bash -c 'export GIT_DIR=${bareNoKey}; git push'`, envCwd, true],
  ["source before push denied (file contents unknown)", "source ./env.sh && git push", envCwd, true],
  // Deny: values the shell expands (substitution, variable, tilde) cannot be resolved here.
  ["GIT_DIR from command substitution denied (unverified)", `GIT_DIR=$(echo ${bareNoKey}) git push`, envCwd, true],
  ["GIT_DIR from variable denied (unverified)", `GIT_DIR="$HOME/x" git push`, envCwd, true],
  ["env GIT_DIR from variable denied (unverified)", `env GIT_DIR=$BARE git push`, envCwd, true],
  ["git -C with variable denied (unverified)", `git -C "$REPO" push origin feat/no-ticket`, envCwd, true],
  ["git -C with tilde denied (unverified)", `git -C ~/rpl-166-nonexistent push origin feat/no-ticket`, envCwd, true],
  // Allow: controls. Option overrides env (git's own precedence); a bare target with its own key is allowed.
  // RPL-392 round 5: explicit refspec here. A bare clone carries no branch upstream, so its implicit push has no reported destination.
  // RPL-392 round 8 (intended change): a GIT_DIR prefix on an enforced push is refused whatever the target's key is (env-based fail closed).
  ["GIT_DIR=<bare with key> git push from keyless cwd refused (round 8)", `GIT_DIR=${bareRpl} git push origin feat/RPL-166-target`, envCwdNoKey, true],
  // RPL-392 round 8 (intended change): a GIT_DIR prefix now marks the push as unknown even when --git-dir wins (the env value is not the target).
  ["--git-dir option overrides GIT_DIR env, but the GIT_DIR prefix still refuses the managed push (round 8)", `GIT_DIR=${bareNoKey} git --git-dir=${repoCwdRpl}/.git push origin feat/RPL-166-cwd`, envCwd, true],
  // RPL-392 round 8 (intended change): a GIT_DIR prefix on an implicit push is refused. The explicit refspec form stays allowed.
  ["GIT_DIR=.git relative to cwd refused for an implicit managed push (round 8)", "GIT_DIR=.git git push", envCwd, true],
  ["plain leading assignment does not change target", "FOO=1 git push origin feat/RPL-166-cwd", envCwd, false],
  ["GIT_TERMINAL_PROMPT=0 git push (unrelated env) allowed", "GIT_TERMINAL_PROMPT=0 git push origin feat/RPL-166-cwd", envCwd, false],
  ["unrelated $ expansion does not make a keyed push unverified", "echo $HOME && git push origin feat/RPL-166-cwd", envCwd, false],
  ["GIT_CONFIG_COUNT leading assignment denied (unmodelled target env)", "GIT_CONFIG_COUNT=1 git push origin feat/RPL-166-cwd", envCwd, true],
  ["GIT_COMMON_DIR leading assignment denied (unmodelled target env)", `GIT_COMMON_DIR=${bareNoKey} git push origin feat/RPL-166-cwd`, envCwd, true],
  // Regression positives: equals and separate-value forms of --git-dir / --work-tree already resolved; they stay denied.
  ["git --git-dir=<bare> --work-tree=<cwd> push denied", `git --git-dir=${bareNoKey} --work-tree=${repoCwdRpl} push`, envCwd, true],
  ["git --git-dir <bare> push (separate value) denied", `git --git-dir ${bareNoKey} push`, envCwd, true],
];
// Every case is evaluated and reported together, so one run shows each case's pass/fail.
const envFailures = [];
for (const [label, command, cwd, expectBlock] of envCases) {
  const event = { tool_name: "Bash", tool_input: { command }, cwd };
  let decision;
  try { decision = evaluatePreToolUse(event, realOptions); } catch (error) { envFailures.push(`${label}: threw ${error.message}`); continue; }
  if (denied(decision) !== expectBlock) envFailures.push(`${label}: expected ${expectBlock ? "deny" : "allow"}, got ${denied(decision) ? "deny" : "allow"}`);
}
assert.deepEqual(envFailures, [], `RPL-166 5차 env/target bypass cases:\n  ${envFailures.join("\n  ")}`);

// RPL-166 6차 (unknown-target policy, "모르면 막기"): a push or PR whose target repository cannot be determined is blocked
// with a reason, never allowed by falling back to the hook's cwd. Each `deny` case is a bypass on the previous code.
// `allow` cases are negative controls: normal pushes, unrelated commands and literal-path pushes keep passing.
const aliasRepo = makeRepo("alias-nokey", "feat/no-ticket");
for (const [key, value] of [["alias.ship", "push origin"], ["alias.shell-push", "!git push origin"], ["alias.st", "status"]]) {
  const r = spawnSync("git", ["-C", aliasRepo, "config", key, value], { encoding: "utf8" });
  assert.equal(r.status, 0, `git config ${key}: ${r.stderr}`);
}
const aliasCwd = aliasRepo;
const policyCases = [
  // Deny: cd / pushd / subshell change the directory before the push, so the hook cwd is not the target.
  ["cd <other no-key> && git push denied (cwd has key)", `cd ${repoTargetNoKey} && git push origin feat/no-ticket`, repoCwdRpl, true],
  ["cd <other no-key>; git push denied (semicolon, refspec, regression)", `cd ${repoTargetNoKey}; git push origin feat/no-ticket`, repoCwdRpl, true],
  ["pushd <other no-key> && git push denied", `pushd ${repoTargetNoKey} && git push origin feat/no-ticket`, repoCwdRpl, true],
  ["(cd <other no-key> && git push) denied", `(cd ${repoTargetNoKey} && git push origin feat/no-ticket)`, repoCwdRpl, true],
  ["cd <other no-key> && git push (no refspec) denied", `cd ${repoTargetNoKey} && git push`, repoCwdRpl, true],
  ["cd <other no-key> && gh pr create denied", `cd ${repoTargetNoKey} && gh pr create --title t --body b`, repoCwdRpl, true],
  ["pushd <other no-key> && git push (no refspec) denied", `pushd ${repoTargetNoKey} && git push`, repoCwdRpl, true],
  ["(cd <other no-key> && git push) (no refspec) denied", `(cd ${repoTargetNoKey} && git push)`, repoCwdRpl, true],
  ["env -C <other no-key> git push (no refspec) denied", `env -C ${repoTargetNoKey} git push`, repoCwdRpl, true],
  ["builtin cd then push denied", `builtin cd ${repoTargetNoKey} && git push origin feat/no-ticket`, repoCwdRpl, true],
  ["env -C <other no-key> git push denied", `env -C ${repoTargetNoKey} git push origin feat/no-ticket`, repoCwdRpl, true],
  // Deny: dynamic command name or git subcommand.
  ["CMD=git; $CMD push denied", "CMD=git; $CMD push origin feat/no-ticket", repoCwdNoKey, true],
  ["$GIT push (unset variable) denied", "$GIT push origin feat/no-ticket", repoCwdRpl, true],
  ["git \"$SUB\" (subcommand variable) denied", 'git "$SUB" origin feat/no-ticket', repoCwdRpl, true],
  ["git $(echo push) denied", "git $(echo push) origin feat/no-ticket", repoCwdRpl, true],
  ["bash -c \"$X\" (unresolved script) denied", 'bash -c "$X"', repoCwdRpl, true],
  ["eval \"$X\" (unresolved script) denied", 'eval "$X"', repoCwdRpl, true],
  ["git <alias> mapping to push denied", "git ship origin feat/no-ticket", aliasCwd, true],
  ["git <shell alias> denied (cannot verify its body)", "git shell-push", aliasCwd, true],
  // Allow: controls.
  ["cd <other> && ls not blocked", `cd ${repoTargetNoKey} && ls`, repoCwdRpl, false],
  ["cd <dir> && echo not blocked", `cd ${repoTargetNoKey} && echo done`, repoCwdRpl, false],
  // RPL-392 round 8 (intended change): the implicit form is refused for a managed repo, so these controls name the refspec.
  ["cd <no-key> then git -C <literal key repo> push allowed (absolute -C)", `cd ${repoTargetNoKey} && git -C ${repoTargetRpl} push origin feat/RPL-166-target`, repoCwdNoKey, false],
  ["normal push in current repo with key allowed", "git push origin feat/RPL-166-cwd", repoCwdRpl, false],
  ["normal push with key via -C literal allowed", `git -C ${repoTargetRpl} push origin feat/RPL-166-target`, repoCwdNoKey, false],
  ["CMD=git; $CMD status not blocked (no push/pr)", "CMD=git; $CMD status", repoCwdRpl, false],
  ["echo $HOME && git status not blocked", "echo $HOME && git status", repoCwdRpl, false],
  ["bash -c \"echo $HOME\" not blocked", 'bash -c "echo $HOME"', repoCwdRpl, false],
  ["git st (alias to status) not blocked", "git st", aliasCwd, false],
];
const policyFailures = [];
for (const [label, command, cwd, expectBlock] of policyCases) {
  const event = { tool_name: "Bash", tool_input: { command }, cwd };
  let decision;
  try { decision = evaluatePreToolUse(event, realOptions); } catch (error) { policyFailures.push(`${label}: threw ${error.message}`); continue; }
  if (denied(decision) !== expectBlock) policyFailures.push(`${label}: expected ${expectBlock ? "deny" : "allow"}, got ${denied(decision) ? "deny" : "allow"}`);
  else if (expectBlock && !/\(RPL-(166|392)\)/u.test(decision.hookSpecificOutput.permissionDecisionReason)) policyFailures.push(`${label}: deny reason lacks RPL-166 explanation`);
}
assert.deepEqual(policyFailures, [], `RPL-166 6차 unknown-target policy cases:\n  ${policyFailures.join("\n  ")}`);

// RPL-166 7차 (Owner decision): the "unknown target -> block" rule applies only when the hook's own repository (cwd) is
// opted in. From a non-opted cwd, unresolvable targets are allowed. Opted-in cwd keeps blocking exactly as before.
// `allow` cases from a non-opted cwd are reproduction cases: the 6차 code blocks them (FAIL before the fix).
const unoptedDefault = makeRepo("cwd-unopted-7", "feat/no-ticket", { optedIn: false });
const optedAlias = makeRepo("alias-opted-7", "feat/no-ticket");
const unoptedAlias = makeRepo("alias-unopted-7", "feat/no-ticket", { optedIn: false });
for (const dir of [optedAlias, unoptedAlias]) {
  const r = spawnSync("git", ["-C", dir, "config", "alias.shell-push", "!git push origin"], { encoding: "utf8" });
  assert.equal(r.status, 0, `git config alias.shell-push: ${r.stderr}`);
}
const unknownTargetForms = [
  ["cd <no-key> && git push", `cd ${repoTargetNoKey} && git push origin feat/no-ticket`],
  ["pushd <no-key> && git push", `pushd ${repoTargetNoKey} && git push origin feat/no-ticket`],
  ["(cd <no-key> && git push)", `(cd ${repoTargetNoKey} && git push origin feat/no-ticket)`],
  ["env -C <no-key> git push", `env -C ${repoTargetNoKey} git push origin feat/no-ticket`],
  ["$CMD push (CMD=git)", "CMD=git; $CMD push origin feat/no-ticket"],
  ["$GIT push (unset variable)", "$GIT push origin feat/no-ticket"],
  ["git \"$SUB\" (subcommand variable)", 'git "$SUB" origin feat/no-ticket'],
  ["git $(echo push)", "git $(echo push) origin feat/no-ticket"],
  ["bash -c \"$X\"", 'bash -c "$X"'],
  ["eval \"$X\"", 'eval "$X"'],
  ["export GIT_DIR then push", `export GIT_DIR=${bareNoKey}; git push`],
  ["source then push", "source ./env.sh && git push"],
  ["GIT_DIR from substitution", `GIT_DIR=$(echo ${bareNoKey}) git push`],
  ["git -C \"$REPO\"", 'git -C "$REPO" push origin feat/no-ticket'],
  ["GIT_CONFIG_COUNT leading assignment", "GIT_CONFIG_COUNT=1 git push origin feat/RPL-166-cwd"],
  ["RPL-303 gh api \"$P\" POST (path variable)", 'gh api "$P" -f title=t -f head=feat/no-ticket'],
  ["RPL-303 gh api -X \"$M\" pulls (method variable)", 'gh api -X "$M" repos/{owner}/{repo}/pulls -f title=t'],
  ["RPL-303 $GH api pulls (program variable)", "$GH api repos/{owner}/{repo}/pulls -f title=t"],
  ["RPL-310 graphql literal head with key (still unverifiable)", `gh api graphql -f query='${gqlLiteral("feat/RPL-310-x")}'`],
  ["RPL-310 graphql literal head without key", `gh api graphql -f query='${gqlLiteral("feat/x")}'`],
  ["RPL-310 graphql -F query literal", `gh api graphql -F query='${gqlLiteral("feat/RPL-310-x")}'`],
  ["RPL-310 graphql --raw-field query literal", `gh api graphql --raw-field query='${gqlLiteral("feat/x")}'`],
  ["RPL-310 graphql variable head", `gh api graphql -f query='${gqlVariable}' -F branch=feat/RPL-310-x`],
  ["RPL-310 graphql createPullRequest without head", "gh api graphql -f query='mutation { createPullRequest(input: {title: \"t\"}) { clientMutationId } }'"],
  ["RPL-310 graphql full URL", `gh api https://api.github.com/graphql -f query='${gqlLiteral("feat/RPL-310-x")}'`],
  ["RPL-310 graphql GHES /api/graphql URL", `gh api https://ghe.example.com/api/graphql -f query='${gqlLiteral("feat/x")}'`],
  ["RPL-310 bash -c graphql", bashC],
  ["RPL-310 graphql query from @file", "gh api graphql -F query=@pr.graphql"],
  ["RPL-310 graphql query @- stdin", "gh api graphql -F query=@-"],
  ["RPL-310 graphql --input", "gh api graphql --input body.json"],
  ["RPL-310 graphql query from shell variable", "gh api graphql -f query=\"$Q\""],
  ["RPL-310 graphql fields without query", "gh api graphql -f foo=bar"],
  ["RPL-310 graphql two createPullRequest mutations (decoy key first)", `gh api graphql -f query='mutation{a:createPullRequest(input:{repositoryId:"R",baseRefName:"master",headRefName:"RPL-310-x",title:"t"}){pullRequest{url}} b:createPullRequest(input:{repositoryId:"R",baseRefName:"master",headRefName:"feat-x",title:"t"}){pullRequest{url}}}'`],
  ["RPL-310 graphql # comment decoy before real head", `gh api graphql -f query='mutation{\n# headRefName: "RPL-310-x"\ncreatePullRequest(input:{repositoryId:"R",baseRefName:"master",headRefName:"feat-x",title:"t"}){pullRequest{url}}}'`],
  ["RPL-310 graphql decoy headRefName inside title string", `gh api graphql -f query='mutation{createPullRequest(input:{repositoryId:"R",baseRefName:"master",title:"headRefName:\\"RPL-310-x\\"",headRefName:"feat-x"}){pullRequest{url}}}'`],
  ["RPL-310 graphql repro1 nested -F i[headRefName] + decoy in after:", `gh api graphql -f k=RPL-310-x -F 'i[repositoryId]=R' -F 'i[headRefName]=feat-x' -f query='mutation($i:CreatePullRequestInput!){createPullRequest(input:$i){pullRequest{comments(first:1,after:"headRefName:$k"){totalCount}}}}'`],
  ["RPL-310 graphql repro2 nested -F i[headRefName] + block-string decoy", `gh api graphql -F 'i[headRefName]=feat-x' -f query='mutation($i:CreatePullRequestInput!){createPullRequest(input:$i){pullRequest{comments(first:1,after:"""headRefName:"RPL-310-x" """){totalCount}}}}'`],
  ["git <shell alias> (!alias)", "git shell-push", optedAlias, unoptedAlias],
];
const unknownFailures = [];
const checkUnknown = (label, event, expectBlock) => {
  const decision = evaluatePreToolUse(event, realOptions);
  if (denied(decision) !== expectBlock) unknownFailures.push(`${label}: expected ${expectBlock ? "deny" : "allow"}, got ${denied(decision) ? "deny" : "allow"}`);
  else if (expectBlock && !/\(RPL-(166|392)\)/u.test(decision.hookSpecificOutput.permissionDecisionReason)) unknownFailures.push(`${label}: deny reason lacks RPL-166 explanation`);
};
for (const [label, command, optedCwd = repoCwdNoKey, unoptedCwd = unoptedDefault] of unknownTargetForms) {
  checkUnknown(`[opted cwd] ${label}`, { tool_name: "Bash", tool_input: { command }, cwd: optedCwd }, true);
  checkUnknown(`[non-opted cwd] ${label}`, { tool_name: "Bash", tool_input: { command }, cwd: unoptedCwd }, false);
}
// Known residual (Owner-accepted): from a non-opted cwd, `cd <opted-in repo> && git push` is not blocked, because the
// hook cannot know the cd target's opt-in state. Kept visible by the "cd <no-key> && git push" non-opted case above.
// PostToolUse: an unresolved gh pr create target is advisory only in an opted-in cwd; silent elsewhere.
const unknownPrPost = (cwd) => ({ tool_name: "Bash", tool_input: { command: `cd ${repoTargetNoKey} && gh pr create --title t` }, cwd, tool_response: { stdout: "https://github.com/ranikun-labs/oh-my-ai/pull/230\n", is_error: false } });
if (evaluatePostToolUse(unknownPrPost(unoptedDefault), realOptions) !== null) unknownFailures.push("[non-opted cwd] PostToolUse unresolved PR target: expected silent, got advisory");
if (!/대상 저장소를 확정할 수 없어/u.test(evaluatePostToolUse(unknownPrPost(repoCwdNoKey), realOptions)?.additionalContext ?? "")) unknownFailures.push("[opted cwd] PostToolUse unresolved PR target: expected advisory");
assert.deepEqual(unknownFailures, [], `RPL-166 7차 opt-in scoped unknown-target cases:\n  ${unknownFailures.join("\n  ")}`);

// Matcher: Claude Code tests the matcher as an unanchored JS regex against the full tool name (mcp__server__tool).
const matcherRe = new RegExp(PRE_TOOL_USE_MATCHER, "u");
for (const name of ["Bash", CREATE_SESSION_TOOL, CREATE_JIRA_TOOL, EXECUTE_WRITE_TOOL, "mcp__atlassian__createJiraIssue"]) {
  assert.ok(matcherRe.test(name), `matcher must match ${name}`);
}
// RPL-166 11차: the generic createJiraIssue alternative is for the field guard (any MCP server). The tracking guard ignores it.
for (const name of ["BashOutput", "Read", "mcp__Atlassian_MCP__getJiraIssue", "mcp__Atlassian_MCP__createConfluenceContent", "xmcp__Atlassian_MCP__createJiraIssue"]) {
  assert.ok(!matcherRe.test(name), `matcher must not match ${name}`);
}
assert.ok(matcherRe.test("mcp__Other__createJiraIssue"), "matcher must dispatch the field guard for any server's createJiraIssue");
assert.ok(isJiraCreateTool(CREATE_JIRA_TOOL) && !isJiraCreateTool("mcp__Other__createJiraIssue"), "create tool pattern");
assert.ok(isAtlassianExecuteWriteTool(EXECUTE_WRITE_TOOL) && !isAtlassianExecuteWriteTool("mcp__Atlassian_MCP__executeRead"), "executeWrite pattern");

// RPL-483: Jira comment advisory. A comment that states new scope (범위·완료 조건·구현 계획) gets one advisory line that asks
// whether a new ticket is needed. It never denies. A progress comment stays silent.
const COMMENT_TOOL = "mcp__Atlassian_MCP__addOrEditJiraIssueComment";
assert.ok(matcherRe.test(COMMENT_TOOL), "matcher dispatches the Jira comment tool");
const scopeComment = "## 범위\n- 코멘트 advisory 훅 추가\n## 완료 조건\n- FAIL→PASS 확인";
const progressComment = "경과: PR 머지 완료, 테스트 통과. 범위 내 변경 없음.";
const commentEvent = body => ({ tool_name: COMMENT_TOOL, tool_input: { cloudId: "x", issueIdOrKey: "RPL-483", commentBody: body }, cwd: root });
const commentFailures = [];
const scopeDecision = evaluatePreToolUse(commentEvent(scopeComment), { optedIn: true });
if (!/새 티켓이 필요한지 확인/u.test(scopeDecision?.systemMessage ?? "")) commentFailures.push("scope comment: expected advisory line");
if (scopeDecision?.systemMessage?.includes("\n")) commentFailures.push("scope comment: advisory must be one line");
if (denied(scopeDecision)) commentFailures.push("scope comment: advisory must never deny");
const viaExecuteWrite = { tool_name: EXECUTE_WRITE_TOOL, tool_input: { name: "addOrEditJiraIssueComment", inputs: { commentBody: scopeComment } }, cwd: root };
if (!/새 티켓이 필요한지 확인/u.test(evaluatePreToolUse(viaExecuteWrite, { optedIn: true })?.systemMessage ?? "")) commentFailures.push("executeWrite scope comment: expected advisory line");
if (evaluatePreToolUse(commentEvent(progressComment), { optedIn: true }) !== null) commentFailures.push("progress comment: expected silent");
if (evaluatePreToolUse(commentEvent(scopeComment), { optedIn: false }) !== null) commentFailures.push("non-opted-in repo: expected silent");
assert.deepEqual(commentFailures, [], `RPL-483 comment advisory cases:\n  ${commentFailures.join("\n  ")}`);

// The matcher string must be identical in claude/settings.json and the merge spec (the merge compares exactly).
const settings = JSON.parse(readFileSync(path.join(root, "claude/settings.json"), "utf8"));
assert.ok(settings.hooks.PreToolUse.some(group => group.matcher === PRE_TOOL_USE_MATCHER), "settings.json PreToolUse matcher equals guard matcher");
// RPL-166 11차: one PreToolUse group per tool, so createJiraIssue runs the dispatcher once (tracking guard, then field guard).
for (const name of [CREATE_JIRA_TOOL, "mcp__Other__createJiraIssue"]) {
  const groups = settings.hooks.PreToolUse.filter(group => new RegExp(group.matcher, "u").test(name));
  assert.equal(groups.length, 1, `${name} must match exactly one PreToolUse group, got ${groups.length}`);
}
const mergeSource = readFileSync(path.join(root, "scripts/merge-runtime-hooks.mjs"), "utf8");
assert.ok(mergeSource.includes(`matcher: "literal:${PRE_TOOL_USE_MATCHER}"`), "merge spec matcher equals guard matcher");
const guardSource = readFileSync(path.join(root, "scripts/lib/jira-tracking-guard.mjs"), "utf8");
for (const [label, text] of [["settings.json", JSON.stringify(settings)], ["merge-runtime-hooks.mjs", mergeSource], ["jira-tracking-guard.mjs", guardSource]]) {
  assert.ok(!/fc35cd8f-3a25-4341-b9aa-6de968784e9f/u.test(text), `${label} must not hardcode a connector UUID`);
}

// RPL-483 review: an install made before the comment matcher has the legacy PreToolUse group. Upgrading must replace that
// wrapper hook, not add a second one (the guard would otherwise run twice per tool call).
{
  const LEGACY_MATCHER = "^(Bash|mcp__claude-code-remote__create_session|mcp__.*[Aa]tlassian.*__(createJiraIssue|executeWrite)|mcp__.+__createJiraIssue)$";
  const currentGroup = settings.hooks.PreToolUse.find(group => group.matcher === PRE_TOOL_USE_MATCHER);
  assert.equal(currentGroup.hooks.length, 1, "jira guard group holds one wrapper hook");
  const wrapperCommand = currentGroup.hooks[0].command;
  const legacy = structuredClone(settings);
  legacy.hooks.PreToolUse = legacy.hooks.PreToolUse.map(group => (group.matcher === PRE_TOOL_USE_MATCHER ? { ...group, matcher: LEGACY_MATCHER } : group));
  const dir = mkdtempSync(path.join(os.tmpdir(), "rpl483-merge-"));
  const target = path.join(dir, "settings.json");
  writeFileSync(target, `${JSON.stringify(legacy, null, 2)}\n`);
  const runMerge = mode => spawnSync(process.execPath, [path.join(root, "scripts/merge-runtime-hooks.mjs"), "--mode", mode, "--runtime", "claude", "--source", path.join(root, "claude/settings.json"), "--target", target], { encoding: "utf8" }).stdout.trim();
  // Scoped to the jira guard's matcher group: the other PreToolUse groups run the same wrapper command for their own guards.
  const wrapperCount = () => JSON.parse(readFileSync(target, "utf8")).hooks.PreToolUse
    .filter(group => group.matcher === PRE_TOOL_USE_MATCHER)
    .reduce((count, group) => count + group.hooks.filter(hook => hook.command === wrapperCommand).length, 0);
  assert.equal(runMerge("check"), "incomplete", "legacy matcher install is not ready");
  assert.equal(runMerge("merge"), "updated", "legacy matcher install is upgraded");
  assert.equal(wrapperCount(), 1, "upgrade leaves exactly one jira guard wrapper (no double run)");
  assert.ok(!JSON.parse(readFileSync(target, "utf8")).hooks.PreToolUse.some(group => group.matcher === LEGACY_MATCHER), "legacy group is removed");
  assert.equal(runMerge("check"), "ready", "upgraded install is ready");
  assert.equal(runMerge("merge"), "ready", "second merge is a no-op");
  assert.equal(wrapperCount(), 1, "second merge keeps one wrapper");
}

// Parser: the lexer/analyzer returns the action it would run, and never analyses single-quoted text.
assert.deepEqual(guardedActions("git -C . push"), ["git push"]);
assert.deepEqual(guardedActions("echo git push"), []);
assert.deepEqual(guardedActions("echo '$(git push)'"), []);
assert.deepEqual(guardedActions("echo \"$(git push)\""), ["git push"]);

// Nesting beyond the limit cannot be analysed: fail-open with a visible warning, never a silent allow.
let deep = "git status";
for (let level = 0; level < 12; level += 1) deep = `echo $(${deep})`;
assert.throws(() => guardedActions(deep), /nesting/u);
const deepPayload = jiraPreToolUsePayload(bash(deep), { options: noRplBranch });
assert.equal(deepPayload.hookSpecificOutput, undefined, "deep nesting must not deny");
assert.match(deepPayload.systemMessage, /fail-open/u);

// Opt-in walk: the marker counts in cwd or in the repository root, found without spawning git.
const walkRepo = mkdtempSync(path.join(os.tmpdir(), "rpl-166-walk-"));
mkdirSync(path.join(walkRepo, ".git"));
mkdirSync(path.join(walkRepo, "sub", "deeper"), { recursive: true });
assert.equal(isJiraTrackingOptedIn(path.join(walkRepo, "sub", "deeper")), false, "repo without marker is not opted in");
mkdirSync(path.join(walkRepo, ".oh-my-ai"), { recursive: true });
writeFileSync(path.join(walkRepo, OPT_IN_MARKER), "");
assert.equal(isJiraTrackingOptedIn(path.join(walkRepo, "sub", "deeper")), true, "subdirectory finds root marker");
assert.equal(isJiraTrackingOptedIn(walkRepo), true, "root finds its marker");

// PostToolUse: PR link advisory on success only. prRepo's origin is the oh-my-ai repository, so the PR URLs below
// belong to this call's target; the fixture does not depend on the checkout's own remote.
const prRepo = makeRepo("pr-origin", "feat/no-ticket");
spawnSync("git", ["-C", prRepo, "remote", "add", "origin", "https://github.com/ranikun-labs/oh-my-ai.git"], { encoding: "utf8" });
const prOk = { tool_name: "Bash", tool_input: { command: "gh pr create --title RPL-166" }, cwd: prRepo, tool_response: { stdout: "https://github.com/ranikun-labs/oh-my-ai/pull/230\n", is_error: false } };
assert.match(evaluatePostToolUse(prOk, rplBranch).additionalContext, /pull\/230/u); assert.match(evaluatePostToolUse(prOk, rplBranch).additionalContext, /RPL-166/u);
assert.equal(evaluatePostToolUse({ ...prOk, tool_response: { stdout: "pull request create failed", is_error: true } }, rplBranch), null, "failed PR not recorded");
assert.equal(evaluatePostToolUse({ ...prOk, tool_response: { stdout: "no url" } }, rplBranch), null, "no PR URL not recorded");
assert.match(evaluatePostToolUse({ ...prOk, tool_input: { command: "gh pr create" } }, noRplBranch).additionalContext, /연결된 RPL 키를 찾지 못했습니다/u, "PR without key reported");

// RPL-166 review finding 2: only the PR URL produced by THIS gh pr create call may be recorded in Jira.
const prUrl = (n) => `https://github.com/ranikun-labs/oh-my-ai/pull/${n}`;
const prPost = (command, stdout) => ({ tool_name: "Bash", tool_input: { command }, cwd: prRepo, tool_response: { stdout, is_error: false } });
// Full-line PR URL printed last is the created PR; an earlier unrelated URL must not win.
assert.match(evaluatePostToolUse(prPost("gh pr create --title RPL-166", `${prUrl(9)}\n${prUrl(230)}\n`), rplBranch).additionalContext, /pull\/230/u, "last PR line is the created PR");
assert.ok(!/pull\/9\b/u.test(evaluatePostToolUse(prPost("gh pr create --title RPL-166", `${prUrl(9)}\n${prUrl(230)}\n`), rplBranch).additionalContext), "unrelated earlier URL not recorded");
// A URL inside prose is not the gh output line; nothing is recorded from it.
assert.equal(evaluatePostToolUse(prPost("gh pr create --title RPL-166", `see ${prUrl(9)} for details\n`), rplBranch), null, "URL inside prose not recorded");
// Another gh call in the same command makes attribution ambiguous: the unrelated URL is not recorded.
const ambiguous = evaluatePostToolUse(prPost("gh pr list && gh pr create --title RPL-166", `${prUrl(9)}\n`), rplBranch);
assert.ok(!/pull\/9\b/u.test(ambiguous?.additionalContext ?? ""), "ambiguous attribution must not record a URL");
// A URL echoed before the create is not recorded when the create's own URL is printed.
assert.match(evaluatePostToolUse(prPost(`echo ${prUrl(7)} && gh pr create --title RPL-166`, `${prUrl(7)}\n${prUrl(230)}\n`), rplBranch).additionalContext, /pull\/230/u, "echoed URL before create not recorded");

// RPL-166 review MAJOR 1 (PostToolUse): the key must come from this PR's own target. A key in another repository's
// branch, named in the same command line, does not make this PR tracked.
const mixedPost = { tool_name: "Bash", tool_input: { command: `git -C ${repoTargetUnopted} push origin feat/RPL-9-unopted && gh pr create --title t` }, cwd: prRepo, tool_response: { stdout: `${prUrl(230)}\n`, is_error: false } };
const mixedCtx = evaluatePostToolUse(mixedPost, noRplBranch).additionalContext;
assert.ok(!/ — RPL-\d+ Jira/u.test(mixedCtx), `key of another repo must not be recorded for this PR: ${mixedCtx}`);
assert.match(mixedCtx, /연결된 RPL 키를 찾지 못했습니다/u, "PR without its own key is reported");

// RPL-166 review MAJOR 2: the PR URL must belong to this call's resolved target repository (gh -R, else cwd origin).
// Otherwise the URL is not recorded and the user is told why.
const ghPost = (command, cwd, stdout) => ({ tool_name: "Bash", tool_input: { command }, cwd, tool_response: { stdout, is_error: false } });
const keyedOptions = { optedIn: true, branch: "feat/RPL-166-pr" };
const recorded = (event) => /PR 링크 확인됨: \S+ — RPL-\d+/u.test(evaluatePostToolUse(event, keyedOptions)?.additionalContext ?? "");
assert.ok(!recorded(ghPost("gh -R other/fork pr create --title RPL-166", prRepo, `${prUrl(230)}\n`)), "URL of a repo other than gh -R target is not recorded");
assert.ok(!recorded(ghPost("gh pr create --title RPL-166", prRepo, "https://github.com/other/fork/pull/5\n")), "URL of a repo other than cwd origin is not recorded");
assert.ok(!recorded(ghPost("gh pr create --title RPL-166", makeRepo("no-origin", "feat/x"), `${prUrl(230)}\n`)), "no -R and no origin: target unknown, not recorded");
assert.ok(recorded(ghPost("gh pr create --title RPL-166", prRepo, `${prUrl(230)}\n`)), "URL of cwd origin is recorded");
assert.ok(recorded(ghPost("gh -R Ranikun-Labs/Oh-My-AI pr create --title RPL-166", prRepo, `${prUrl(230)}\n`)), "gh -R target matches URL case-insensitively");
assert.match(evaluatePostToolUse(ghPost("gh -R other/fork pr create --title RPL-166", prRepo, `${prUrl(230)}\n`), keyedOptions).additionalContext, /대상 저장소/u, "mismatch explains why nothing was recorded");

// CLI path: the real hook entry point emits a deny JSON and stays silent for allowed calls.
function runHook(event) {
  const result = spawnSync(process.execPath, [path.join(root, "scripts/oh-my-ai.mjs"), "hook", "claude", "PreToolUse"], {
    input: JSON.stringify(event),
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
// Opt-in fixture repo: marker present, branch has no RPL key, so the PR is denied.
const optedDir = mkdtempSync(path.join(os.tmpdir(), "rpl-166-opted-"));
mkdirSync(path.join(optedDir, ".oh-my-ai"), { recursive: true });
writeFileSync(path.join(optedDir, OPT_IN_MARKER), "");
const plainDir = mkdtempSync(path.join(os.tmpdir(), "rpl-166-plain-"));
assert.equal(isJiraTrackingOptedIn(optedDir), true, "marker detected");
assert.equal(isJiraTrackingOptedIn(plainDir), false, "no marker means not opted in");
const blockedOut = runHook({ tool_name: "Bash", tool_input: { command: "gh pr create --title x" }, cwd: optedDir });
assert.ok(blockedOut, "blocked call must emit a decision");
assert.equal(JSON.parse(blockedOut).hookSpecificOutput.permissionDecision, "deny");
assert.equal(runHook({ tool_name: "Bash", tool_input: { command: "git push origin x" }, cwd: plainDir }), "", "non-opted push is silent");
assert.equal(runHook({ tool_name: "Read", tool_input: { file_path: "/x" } }), "", "allowed call is silent");

// RPL-166 fail-open with visible warning: an internal guard error never blocks, but the user sees it.
const boom = () => { throw new TypeError("boom: simulated guard fault"); };
const warnRe = /Jira 가드 오류로 검사 생략됨.*TypeError: boom/u;
let failures = 0;
const preFail = jiraPreToolUsePayload(bash("git push -u origin feat/x"), { evaluate: boom, onFailure: () => { failures += 1; } });
assert.equal(preFail.hookSpecificOutput, undefined, "pre failure must not deny");
assert.match(preFail.systemMessage, warnRe, "pre failure shows warning");
assert.equal(failures, 1, "pre failure is logged once");
assert.equal(jiraPreToolUsePayload(bash("git status")), null, "no warning on normal allowed call");
assert.equal(jiraPreToolUsePayload(bash("git push -u origin feat/x"), { options: notOptedIn }), null, "non-opted repo stays silent");
const preDeny = jiraPreToolUsePayload(bash("git push -u origin feat/x"), { options: noRplBranch });
assert.equal(preDeny.hookSpecificOutput.permissionDecision, "deny");
assert.equal(preDeny.systemMessage, undefined, "normal deny has no warning");
const postFail = jiraPostToolUseFields(prOk, { evaluate: boom, options: rplBranch });
assert.match(postFail.systemMessage, warnRe, "post failure shows warning");
assert.equal(postFail.additionalContext, undefined, "post failure adds no tracking context");
const postOk = jiraPostToolUseFields(prOk, { options: rplBranch });
assert.match(postOk.additionalContext, /pull\/230/u);
assert.equal(postOk.systemMessage, undefined, "normal post has no warning");

// RPL-166 8차 (Codex review): reproduction cases. `[M*]` expectations fail on the 7차 code; `control` cases pass before and after.
const eightFailures = [];
const expectDeny = (label, event, options = realOptions) => {
  if (!denied(evaluatePreToolUse(event, options))) eightFailures.push(`${label}: expected deny, got allow`);
};
const expectAllow = (label, event, options = realOptions) => {
  const decision = evaluatePreToolUse(event, options);
  if (denied(decision)) eightFailures.push(`${label}: expected allow, got deny: ${JSON.stringify(decision)}`);
};
const gitIn = (dir, ...args) => {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
};

// MAJOR 1a: `gh pr new` is the alias of `gh pr create` and must be guarded the same way.
expectDeny("[M1a] gh pr new (alias of create) from opted repo denied", inRepo(repoCwdNoKey, "gh pr new --title t --body b"));
expectAllow("[M1a control] gh pr view is not guarded", inRepo(repoCwdNoKey, "gh pr view 12"));

// MAJOR 1b: `gh -R <owner/repo>` naming an opted-in checkout beside a non-opted cwd is judged by that checkout's marker.
const crossTarget = makeRepo("cross-target-8", "feat/no-ticket");
const crossPlain = makeRepo("cross-plain-8", "feat/no-ticket", { optedIn: false });
const crossCwd = makeRepo("cross-cwd-8", "feat/no-ticket", { optedIn: false });
gitIn(crossTarget, "remote", "add", "origin", "https://github.com/acme-labs/target-8.git");
gitIn(crossPlain, "remote", "add", "origin", "https://github.com/acme-labs/plain-8.git");
gitIn(crossCwd, "remote", "add", "origin", "https://github.com/acme-labs/cwd-8.git");
expectDeny("[M1b] gh -R opted-in repo from non-opted cwd (no key) denied", inRepo(crossCwd, "gh -R acme-labs/target-8 pr create --title t --body b"));
expectAllow("[M1b control] gh -R non-opted repo from non-opted cwd allowed", inRepo(crossCwd, "gh -R acme-labs/plain-8 pr create --title t --body b"));
expectDeny("[M1b control] gh -R other repo without --head denied: head branch unknown (RPL-392 fail-closed)", inRepo(crossCwd, "gh -R acme-labs/target-8 pr create --title 'RPL-166 x' --body b"));
expectAllow("[M1b control] gh -R opted-in repo with keyed --head allowed", inRepo(crossCwd, "gh -R acme-labs/target-8 pr create --head feat/RPL-166-x --title t --body b"));

// MAJOR 1c: `--all` / `--mirror` push every local branch, and each pushed ref is judged on its own.
const mixedRepo = makeRepo("push-all-mixed-8", "feat/RPL-166-main");
gitIn(mixedRepo, "branch", "feat/no-ticket-x");
const keyedRepo = makeRepo("push-all-keyed-8", "feat/RPL-166-a");
gitIn(keyedRepo, "branch", "feat/RPL-9-b");
expectDeny("[M1c] git push origin --all with a keyless branch denied (cwd keyed)", inRepo(repoCwdRpl, `git -C ${mixedRepo} push origin --all`));
expectDeny("[M1c] git push --mirror with a keyless branch denied (cwd keyed)", inRepo(repoCwdRpl, `git -C ${mixedRepo} push --mirror origin`));
expectDeny("[M1c] multiple refspecs: keyless second branch denied even with command key", inRepo(repoCwdRpl, `git -C ${mixedRepo} push origin feat/RPL-166-main feat/no-ticket-x # RPL-166`));
// RPL-392 round 9 (intended change, D-m01): --all into a managed repository is refused even when every branch is keyed. The
// multi-branch push takes one named branch per refspec instead. This control used to be allowed.
expectDeny("[M1c control] push --all with every branch keyed refused in a managed repo (round 9)", inRepo(repoCwdNoKey, `git -C ${keyedRepo} push origin --all`));
expectAllow("[M1c control] single keyed branch allowed", inRepo(repoCwdNoKey, `git -C ${mixedRepo} push origin feat/RPL-166-main`));

// MAJOR 2a: required Jira fields must carry a value; an empty option id or empty Description value is not satisfied.
const jiraWith = (patch) => ({ tool_name: CREATE_JIRA_TOOL, tool_input: { ...goodJira.tool_input, ...patch } });
expectDeny("[M2a] empty Product option id denied", jiraWith({ additional_fields: { customfield_10108: { id: "", value: "Oh My AI" }, customfield_10109: { id: "10032" } } }), noRplBranch);
expectDeny("[M2a] blank summary denied", jiraWith({ summary: "   " }), noRplBranch);
expectDeny("[M2a] Description 'Product:' with empty value (value on next line) denied", jiraWith({ description: goodDescription.replace("Product: Oh My AI", "Product:") }), noRplBranch);
expectAllow("[M2a control] complete create allowed", goodJira, noRplBranch);

// MAJOR 2b: a PR URL is reported as created only when this call created it. "already exists" means an existing PR.
const existsPost = (stdout, stderr) => ({ tool_name: "Bash", tool_input: { command: "gh pr create --title RPL-166" }, cwd: prRepo, tool_response: { stdout, stderr, is_error: false } });
const createdReported = (event) => CREATED_CLAIM.test(evaluatePostToolUse(event, realOptions)?.additionalContext ?? "");
if (createdReported(existsPost("a pull request already exists:\nhttps://github.com/ranikun-labs/oh-my-ai/pull/230\n", ""))) eightFailures.push("[M2b] existing PR URL printed with 'already exists' (stdout) reported as created");
if (createdReported(existsPost("https://github.com/ranikun-labs/oh-my-ai/pull/230\n", "a pull request for branch already exists"))) eightFailures.push("[M2b] existing PR URL with 'already exists' (stderr) reported as created");
// Control (passes before the fix too): omitted create, an existing PR URL from gh pr view is never reported as created.
if (createdReported({ tool_name: "Bash", tool_input: { command: "gh pr view 230" }, cwd: prRepo, tool_response: { stdout: "https://github.com/ranikun-labs/oh-my-ai/pull/230\n", stderr: "", is_error: false } })) eightFailures.push("[M2b control] omitted create (gh pr view) reported as created");

assert.deepEqual(eightFailures, [], `RPL-166 8차 Codex review cases:\n  ${eightFailures.join("\n  ")}`);

// RPL-166 9차 review MAJOR repros. Each block fails on the code before its fix and passes after it.
const nineFailures = [];
const nineCheck = (label, ok) => { if (!ok) nineFailures.push(label); };
const nineParent = mkdtempSync(path.join(os.tmpdir(), "guard-9th-"));
function repoIn(parent, name, branch, { optedIn = true, origin = null } = {}) {
  const dir = path.join(parent, name);
  mkdirSync(dir, { recursive: true });
  const git = (...args) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q", "-b", branch);
  git("commit", "-q", "--allow-empty", "-m", "init");
  if (origin) git("remote", "add", "origin", origin);
  if (optedIn) {
    mkdirSync(path.join(dir, ".oh-my-ai"), { recursive: true });
    writeFileSync(path.join(dir, OPT_IN_MARKER), "");
  }
  return dir;
}

// (1) GH_REPO names an opted-in checkout beside a non-opted cwd: the target's marker and branch must decide.
const ghEnvPlain = repoIn(nineParent, "gh-env-plain", "feat/no-ticket", { optedIn: false, origin: "https://github.com/ranikun-labs/gh-env-plain.git" });
repoIn(nineParent, "gh-env-target", "feat/no-ticket", { optedIn: true, origin: "https://github.com/ranikun-labs/gh-env-target.git" });
nineCheck("[9th GH_REPO] GH_REPO=<opted-in repo> from non-opted cwd denied", denied(evaluatePreToolUse(
  inRepo(ghEnvPlain, "GH_REPO=ranikun-labs/gh-env-target gh pr create --title t --body b"), realOptions)));

// (2) More than 64 siblings: the opted-in checkout must be found even when it is not among the first 64 entries.
const manyParent = path.join(nineParent, "many");
mkdirSync(manyParent, { recursive: true });
const manyPlain = repoIn(manyParent, "many-plain", "feat/no-ticket", { optedIn: false, origin: "https://github.com/ranikun-labs/many-plain.git" });
repoIn(manyParent, "zz-many-target", "feat/no-ticket", { optedIn: true, origin: "https://github.com/ranikun-labs/zz-many-target.git" });
for (let pad = 0; pad < 500 && readdirSync(manyParent).indexOf("zz-many-target") < 64; pad += 1) {
  mkdirSync(path.join(manyParent, `pad-${String(pad).padStart(3, "0")}`));
}
const manyIndex = readdirSync(manyParent).indexOf("zz-many-target");
nineCheck(`[9th siblings] fixture places the target at index ${manyIndex} (>= 64)`, manyIndex >= 64);
nineCheck("[9th siblings] opted-in checkout beyond 64 entries denied", denied(evaluatePreToolUse(
  inRepo(manyPlain, "gh -R ranikun-labs/zz-many-target pr create --title t --body b"), realOptions)));

// RPL-166 11차: PostToolUse states only the PR link the command printed. It never says that this call created the PR,
// so no output may contain a success or created claim, even when the printed URL came from a command that did not create it.
const LINK_FACT = /PR 링크 확인됨: \S+/u;
const prCall = (command, stdout = `${prUrl(230)}\n`, cwd = prRepo) => ({ tool_name: "Bash", tool_input: { command }, cwd, tool_response: { stdout, stderr: "", is_error: false } });
const linkText = (event, options = keyedOptions) => evaluatePostToolUse(event, options)?.additionalContext ?? "";
const elevenFailures = [];
const elevenCheck = (label, ok) => { if (!ok) elevenFailures.push(label); };
// Earlier false-success cases (false &&, || fallback, shell script then create): the printed link is stated, nothing is claimed.
for (const command of [
  "false && gh pr create --title RPL-166; echo https://github.com/ranikun-labs/oh-my-ai/pull/230",
  "gh pr create --title RPL-166 || cat .pr-url",
  "false && gh pr create --title RPL-166; true",
  "gh pr create --title RPL-166 | cat",
  "./x.sh && gh pr create --title RPL-166",
]) {
  const text = linkText(prCall(command));
  elevenCheck(`[11th no-claim] no success/created wording: ${command}`, !CREATED_CLAIM.test(text));
  elevenCheck(`[11th no-claim] printed link is stated: ${command}`, LINK_FACT.test(text));
}
// Control: a sole create that prints the link is stated with the ticket step; the wording stays factual.
const soleText = linkText(prCall("gh pr create --title RPL-166"));
elevenCheck("[11th link] wording is 'PR 링크 확인됨: <URL> — <key> Jira 티켓에 이 링크를 남기세요'", /PR 링크 확인됨: https:\/\/github\.com\/ranikun-labs\/oh-my-ai\/pull\/230 — RPL-166 Jira 티켓에 이 링크를 남기세요/u.test(soleText));
elevenCheck("[11th link] sole create has no success/created wording", !CREATED_CLAIM.test(soleText));
// Repository check still applies: a URL of another repository is not stated for this call.
elevenCheck("[11th repo] other repository's URL is not stated", !LINK_FACT.test(linkText(prCall("gh -R other/fork pr create --title RPL-166", `${prUrl(230)}\n`), keyedOptions)));
// Already-exists output is an existing PR link, not a claim that this call created it.
elevenCheck("[11th already exists] no created claim", !CREATED_CLAIM.test(linkText(existsPost("a pull request already exists:\nhttps://github.com/ranikun-labs/oh-my-ai/pull/230\n", ""))));
// Control: a command that is not a create produces no link statement.
elevenCheck("[11th control] gh pr view states nothing", linkText({ tool_name: "Bash", tool_input: { command: "gh pr view 230" }, cwd: prRepo, tool_response: { stdout: `${prUrl(230)}\n`, stderr: "", is_error: false } }) === "");
// Line continuation (fix 2): a backslash-newline splits the command, and the create and the push are still detected.
elevenCheck("[11th continuation] gh pr create split by backslash-newline is detected", LINK_FACT.test(linkText(prCall("gh pr \\\n  create --title RPL-166"))));
elevenCheck("[11th continuation] git push split by backslash-newline is denied", denied(evaluatePreToolUse(bash("git push \\\n  origin feat/no-ticket"), noRplBranch)));
assert.deepEqual(elevenFailures, [], `RPL-166 11th review repros:\n  ${elevenFailures.join("\n  ")}`);


// RPL-311: cloud sessions check the PR title for an RPL key (the platform forces `claude/*` branch names).
const cloudUnmarked = { branch: "claude/affectionate-darwin-abc", optedIn: false, cloud: true };
const cloudMarked = { ...cloudUnmarked, optedIn: true };
const localKeyBranch = { branch: "feat/RPL-311-x", optedIn: true, cloud: false };
const restPulls = fields => `gh api repos/ranikun-labs/oh-my-ai/pulls ${fields}`;
const cloudCases = [
  // label, command, options, expectBlock
  ["[cloud] title without key denied", 'gh pr create --title "feat: no key" --body b', cloudUnmarked, true],
  ["[cloud] title with key allowed on claude/* branch", 'gh pr create --title "feat: x (RPL-123)" --body b', cloudUnmarked, false],
  ["[cloud] title with key allowed, marker present", 'gh pr create --title "feat: x (RPL-123)"', cloudMarked, false],
  ["[cloud] title without key denied, marker present", 'gh pr create --title "feat: x"', cloudMarked, true],
  ["[cloud] --title=value form", 'gh pr create --title="feat: x (RPL-123)"', cloudUnmarked, false],
  ["[cloud] -t value form", 'gh pr create -t "x RPL-123"', cloudUnmarked, false],
  ["[cloud] attached -tvalue form", "gh pr create -tRPL-123", cloudUnmarked, false],
  ["[cloud] cluster -dt form", 'gh pr create -dt "x RPL-123"', cloudUnmarked, false],
  ["[cloud] key only in body is not enough", 'gh pr create --title "x" --body "RPL-123"', cloudUnmarked, true],
  ["[cloud] key only in head branch is not enough", 'gh pr create --title "x" --head rpl-123-x', cloudUnmarked, true],
  ["[cloud] last --title wins (no key)", 'gh pr create --title "RPL-123" --title "x"', cloudUnmarked, true],
  ["[cloud] gh pr new alias checked", 'gh pr new --title "x"', cloudUnmarked, true],
  // RPL-392 (intended change, MAJOR-01): the -R repository owns the decision. o/r is external, so it is not checked in cloud.
  ["[cloud] -R external repo not checked (owner from -R, RPL-392)", 'gh -R o/r pr create --title x', cloudUnmarked, false],
  ["[cloud] --fill denied even with key", 'gh pr create --fill --title "RPL-123"', cloudUnmarked, true],
  ["[cloud] --fill-first denied", "gh pr create --fill-first", cloudUnmarked, true],
  ["[cloud] --fill-verbose denied", "gh pr create --fill-verbose", cloudUnmarked, true],
  ["[cloud] -f denied", 'gh pr create -f --title "RPL-123"', cloudUnmarked, true],
  ["[cloud] --web denied", 'gh pr create --web --title "RPL-123"', cloudUnmarked, true],
  ["[cloud] --template denied", 'gh pr create --template t.md --title "RPL-123"', cloudUnmarked, true],
  ["[cloud] title missing denied", "gh pr create --body b", cloudUnmarked, true],
  ["[cloud] --body-file only denied", "gh pr create --body-file b.md", cloudUnmarked, true],
  ["[cloud] empty title denied", 'gh pr create --title ""', cloudUnmarked, true],
  ["[cloud] title from variable denied", 'gh pr create --title "$T"', cloudUnmarked, true],
  ["[cloud] title from substitution denied", 'gh pr create --title "$(git log -1 --format=%s)"', cloudUnmarked, true],
  ["[cloud] literal key plus variable allowed", 'gh pr create --title "RPL-123 $T"', cloudUnmarked, false],
  ["[cloud] single-quoted $ is literal text", "gh pr create --title 'RPL-123 costs $5'", cloudUnmarked, false],
  ["[cloud] nested bash -c checked", `bash -c 'gh pr create --title "x"'`, cloudUnmarked, true],
  ["[cloud] REST title with key allowed", restPulls('-f title="x (RPL-123)" -f head=claude/x -f base=master'), cloudUnmarked, false],
  ["[cloud] REST title without key denied", restPulls('-f title="x" -f head=claude/x -f base=master'), cloudUnmarked, true],
  ["[cloud] REST -F title with key allowed", restPulls('-F title="x RPL-123" -f head=claude/x'), cloudUnmarked, false],
  ["[cloud] REST --raw-field form", restPulls('--raw-field title="x RPL-123"'), cloudUnmarked, false],
  ["[cloud] REST --field= form", restPulls("--field=title='x RPL-123'"), cloudUnmarked, false],
  ["[cloud] REST head key is not enough", restPulls('-f title=x -f head=rpl-123-x'), cloudUnmarked, true],
  ["[cloud] REST title missing denied", restPulls("-f head=claude/x -f base=master"), cloudUnmarked, true],
  ["[cloud] REST issue conversion denied", restPulls("-F issue=12 -f head=claude/x"), cloudUnmarked, true],
  ["[cloud] REST title plus issue denied even with key", restPulls('-f title="x RPL-123" -F issue=12 -f head=claude/x'), cloudUnmarked, true],
  ["[cloud] RPL-0 title key denied", 'gh pr create --title "x (RPL-0)"', cloudUnmarked, true],
  ["[cloud] RPL-01 title key denied", 'gh pr create --title "x (RPL-01)"', cloudUnmarked, true],
  ["[cloud] RPL-10 title key allowed", 'gh pr create --title "x (RPL-10)"', cloudUnmarked, false],
  ["[cloud] REST -F title=@file denied", restPulls("-F title=@t.txt"), cloudUnmarked, true],
  ["[cloud] REST -F title=@- denied", restPulls("-F title=@-"), cloudUnmarked, true],
  ["[cloud] REST --input denied", restPulls("--input body.json"), cloudUnmarked, true],
  ["[cloud] REST title from variable denied", restPulls('-f title="$T"'), cloudUnmarked, true],
  ["[cloud] REST dynamic path denied", 'gh api "repos/$R/pulls" -f title="RPL-123"', cloudUnmarked, true],
  ["[cloud] REST GET list is not a PR create", "gh api repos/ranikun-labs/oh-my-ai/pulls", cloudUnmarked, false],
  ["[cloud] GraphQL createPullRequest denied even with key", `gh api graphql -f query='${gqlLiteral("claude/x").replace('title: "t"', 'title: "RPL-123"')}'`, cloudUnmarked, true],
  // RPL-392 (intended change): cloud + Ranikun repository enforces the rules without a marker, and a new claude/* name is denied there.
  ["[cloud] git push on claude/* branch denied in Ranikun repo without marker (RPL-392)", "git push -u origin claude/x", cloudUnmarked, true],
  ["[cloud] git push on claude/* branch keeps marker rule (marker)", "git push -u origin claude/x", cloudMarked, true],
  ["[cloud] unrelated command allowed", "git status", cloudUnmarked, false],
  ["[local] keyless branch push blocked", "git push -u origin feat/x", { branch: "feat/x", optedIn: true, cloud: false }, true],
  ["[local] pr create keyless title allowed when head branch has key", 'gh pr create --title "x" --head feat/RPL-311-x', localKeyBranch, false],
  ["[local] pr create keyless everything blocked", 'gh pr create --title "x"', { branch: "feat/x", optedIn: true, cloud: false }, true],
  ["[local] not opted in stays silent (even keyless title)", 'gh pr create --title "x"', { branch: "claude/x", optedIn: false, cloud: false }, false],
  ["[local] REST pulls keyless head blocked", restPulls("-f title=x -f head=claude/x"), { branch: "claude/x", optedIn: true, cloud: false }, true],
  ["[local] GraphQL createPullRequest blocked", `gh api graphql -f query='${gqlLiteral("claude/x")}'`, { branch: "claude/x", optedIn: true, cloud: false }, true],
];
for (const [label, command, options, expectBlock] of cloudCases) {
  assert.equal(denied(evaluatePreToolUse(bash(command), options)), expectBlock, `${label}: ${command}`);
}
// Denial reasons are actionable Korean text naming the title fix.
for (const command of ['gh pr create --title "x"', "gh pr create --fill", restPulls("-f title=x")]) {
  const reason = evaluatePreToolUse(bash(command), cloudUnmarked).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /RPL-311/u, command);
  assert.match(reason, /--title "\.\.\. \(RPL-123\)"/u, command);
}
// Env detection: CLAUDE_CODE_REMOTE=true turns cloud mode on, anything else is local; options.cloud overrides the env.
const withEnv = (value, fn) => {
  const before = process.env.CLAUDE_CODE_REMOTE;
  if (value === undefined) delete process.env.CLAUDE_CODE_REMOTE; else process.env.CLAUDE_CODE_REMOTE = value;
  try { return fn(); } finally { if (before === undefined) delete process.env.CLAUDE_CODE_REMOTE; else process.env.CLAUDE_CODE_REMOTE = before; }
};
const unmarked = { branch: "claude/x", optedIn: false };
assert.equal(denied(withEnv("true", () => evaluatePreToolUse(bash('gh pr create --title "x"'), unmarked))), true, "env true: keyless title denied without marker");
assert.equal(denied(withEnv("true", () => evaluatePreToolUse(bash('gh pr create --title "x RPL-1"'), unmarked))), false, "env true: keyed title allowed");
// RPL-392 (intended change): the root checkout is the Ranikun repository, so cloud mode enforces it without a marker.
assert.equal(denied(withEnv("true", () => evaluatePreToolUse(bash("git push -u origin claude/x"), unmarked))), true, "env true: Ranikun push of claude/* denied without marker (RPL-392)");
for (const value of [undefined, "", "false", "1", "TRUE"]) {
  assert.equal(denied(withEnv(value, () => evaluatePreToolUse(bash('gh pr create --title "x"'), unmarked))), false, `env ${JSON.stringify(value)}: local, not opted in, silent`);
}
assert.equal(denied(withEnv("true", () => evaluatePreToolUse(bash('gh pr create --title "x"'), { ...unmarked, cloud: false }))), false, "options.cloud=false overrides env true");
// CLI path: the hook process sees CLAUDE_CODE_REMOTE and denies a keyless title in an unmarked checkout.
{
  const dir = mkdtempSync(path.join(os.tmpdir(), "rpl-311-cloud-"));
  spawnSync("git", ["init", "-q", "-b", "feat/RPL-311-cloud", dir], { encoding: "utf8" });
  // RPL-392 review: an unborn checkout has no readable branch, which now fails closed. Give it a commit and a named branch.
  spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"], { encoding: "utf8" });
  // RPL-392: cloud enforcement needs a Ranikun origin (a repository without one is not enforced), so the fixture names one.
  spawnSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/ranikun-labs/rpl-311-cloud.git"], { encoding: "utf8" });
  const run = (envValue, command) => {
    const env = { ...process.env };
    if (envValue === undefined) delete env.CLAUDE_CODE_REMOTE; else env.CLAUDE_CODE_REMOTE = envValue;
    const r = spawnSync(process.execPath, [path.join(root, "scripts/oh-my-ai.mjs"), "hook", "claude", "PreToolUse"], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: dir }), encoding: "utf8", timeout: 10000, env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  assert.match(run("true", 'gh pr create --title "x"'), /"permissionDecision":"deny"/u, "cloud CLI: keyless title denied");
  assert.equal(run("true", 'gh pr create --title "x RPL-311"'), "", "cloud CLI: keyed title silent");
  assert.equal(run(undefined, 'gh pr create --title "x"'), "", "local CLI: unmarked checkout stays silent");
}

// RPL-371: a key counts only where it names the guarded call itself: its branch, or the title/body argument of its own
// gh pr create / gh api pulls. Commit messages, shell comments, echo arguments and other command text never clear a call.
// Each case below is a bypass repro (FAIL before the fix) or a control that must keep passing.
{
  const rpl371 = [];
  const denyCase = (label, event, options = realOptions) => {
    if (!denied(evaluatePreToolUse(event, options))) rpl371.push(`${label}: expected deny, got allow`);
  };
  const allowCase = (label, event, options = realOptions) => {
    const decision = evaluatePreToolUse(event, options);
    if (denied(decision)) rpl371.push(`${label}: expected allow, got deny: ${JSON.stringify(decision)}`);
  };
  const r371Cwd = makeRepo("rpl371-cwd", "feat/no-ticket");
  const r371CwdKeyed = makeRepo("rpl371-cwd-keyed", "feat/RPL-371-cwd");
  // RPL-392 review: positive controls need a compliant branch; r371Cwd stays keyless for the bypass denials.
  const r371Named = makeRepo("rpl371-named", "feat/RPL-371-cwd");
  const r371Target = makeRepo("rpl371-target", "feat/no-ticket");
  const inR = (cwd, command) => ({ tool_name: "Bash", tool_input: { command }, cwd });
  // 1) commit message only
  denyCase("[RPL-371 1] commit message key does not clear push", inR(r371Cwd, "git commit -m 'RPL-1 fix' && git push origin feat/no-ticket"));
  denyCase("[RPL-371 1] commit message key does not clear gh pr create", inR(r371Cwd, "git commit -m 'RPL-1' && gh pr create --title t --body b"));
  // 2) trailing shell comment
  denyCase("[RPL-371 2] trailing # RPL-1 does not clear push", inR(r371Cwd, "git push origin feat/no-ticket # RPL-1"));
  denyCase("[RPL-371 2] trailing # RPL-1 does not clear gh pr create", inR(r371Cwd, "gh pr create --title t --body b # RPL-1"));
  denyCase("[RPL-371 2] trailing # RPL-1 does not clear REST pulls", inR(r371Cwd, "gh api repos/{owner}/{repo}/pulls -f title=t -f head=feat/x # RPL-1"));
  // 3) echo / prefix word
  denyCase("[RPL-371 3] echo RPL-1; prefix does not clear push", inR(r371Cwd, "echo RPL-1; git push origin feat/no-ticket"));
  denyCase("[RPL-371 3] echo RPL-1 && prefix does not clear push (cwd keyed)", inR(r371CwdKeyed, "echo RPL-1 && git push origin feat/no-ticket"));
  // 4) nonexistent key number: the hook cannot confirm Jira existence, so only the position rule can stop it
  denyCase("[RPL-371 4] RPL-99999 in comment does not clear push", inR(r371Cwd, "git push origin feat/no-ticket # RPL-99999"));
  denyCase("[RPL-371 4] RPL-99999 in echo does not clear push", inR(r371Cwd, "echo RPL-99999; git push origin feat/no-ticket"));
  // 5) push to master carrying a key outside the branch position
  denyCase("[RPL-371 5] HEAD:master push with comment key denied", inR(r371CwdKeyed, "git push origin HEAD:master # RPL-1"));
  denyCase("[RPL-371 5] master push after echo key denied (cwd keyed)", inR(r371CwdKeyed, "echo RPL-1 && git push origin HEAD:master"));
  denyCase("[RPL-371 5] git -C target master push with command key denied", inR(r371CwdKeyed, `git -C ${r371Target} push origin HEAD:master # RPL-1`));
  // 6) MAJOR-1: a value option that takes the next word (even one starting with "-") must consume it, so that word is never
  // read as a title/body key. Before the fix, the --body/--title words after such an option were counted as the call's text.
  denyCase("[RPL-371 6] --body-file consumes --body=RPL-1 (echo prefix)", inR(r371Cwd, "echo hi > ./--body=RPL-1 && gh pr create --title t --body-file --body=RPL-1"));
  denyCase("[RPL-371 6] --body-file consumes --title=RPL-1", inR(r371Cwd, "gh pr create --body b --body-file --title=RPL-1 --title t"));
  denyCase("[RPL-371 6] --label consumes --body=RPL-1", inR(r371Cwd, "gh pr create --title t --body b --label --body=RPL-1"));
  denyCase("[RPL-371 6] --reviewer consumes --body=RPL-1", inR(r371Cwd, "gh pr create --title t --body b --reviewer --body=RPL-1"));
  denyCase("[RPL-371 6] --base and --milestone consume --title=RPL-1", inR(r371Cwd, "gh pr create --title t --body b --base master --milestone --title=RPL-1"));
  denyCase("[RPL-371 6] short -l consumes --body=RPL-1 (control, already denied)", inR(r371Cwd, "gh pr create --title t --body b -l --body=RPL-1"));
  // Controls: the legitimate positions keep passing.
  denyCase("[RPL-392] key in PR title does not clear a keyless non-matching branch", inR(r371Cwd, "gh pr create --title 'RPL-1 x' --body b"));
  allowCase("[RPL-371 ctl] --body-file - then --body key", inR(r371Named, "gh pr create --title t --body-file - --body 'RPL-1'"));
  allowCase("[RPL-371 ctl] --title with key and --body-file -", inR(r371Named, "gh pr create --title 'RPL-1 x' --body-file - --label x"));
  allowCase("[RPL-371 ctl] --title=RPL-1 form", inR(r371Named, "gh pr create --title=RPL-1 --body b"));
  allowCase("[RPL-371 ctl] -tRPL-1 cluster", inR(r371Named, "gh pr create -tRPL-1 -b b"));
  allowCase("[RPL-371 ctl] key in pushed branch name allowed", inR(r371Cwd, "git push origin feat/RPL-371-x"));
  allowCase("[RPL-371 ctl] key in gh pr create --title", inR(r371Named, "gh pr create --title 'RPL-1 x' --body b"));
  allowCase("[RPL-371 ctl] key in gh pr create --body", inR(r371Named, "gh pr create --title t --body 'Jira: RPL-1'"));
  allowCase("[RPL-371 ctl] key in gh pr create -b", inR(r371Named, "gh pr create --title t -b 'RPL-7'"));
  allowCase("[RPL-371 ctl] key in gh pr create --body=value", inR(r371Named, "gh pr create --title t --body=RPL-7"));
  allowCase("[RPL-371 ctl] key in REST pulls body field", inR(r371Named, "gh api repos/{owner}/{repo}/pulls -f title=t -f body='RPL-1' -f head=feat/RPL-303-x"));
  allowCase("[RPL-371 ctl] key in REST pulls title field", inR(r371Named, "gh api repos/{owner}/{repo}/pulls -f 'title=RPL-303 guard' -f head=feat/RPL-303-x -f base=master"));
  allowCase("[RPL-371 ctl] keyed cwd branch with keyless title/body PR allowed", inR(r371CwdKeyed, "gh pr create --title t --body b"));
  denyCase("[RPL-371 ctl] PR title key clears its own call (naming still denies) in a chained command", inR(r371Cwd, "git commit -m 'x' && gh pr create --title 'RPL-1 x' --body b"));
  if (rpl371.length) assert.fail(`RPL-371 bypass cases:\n  ${rpl371.join("\n  ")}`);
}


// RPL-392: branch-name rule. Names are judged by the pure verdict, then through the PreToolUse path (new branch and PR create).
const nameFixtures = [
  ["feat/RPL-1-a", "pass"], ["fix/RPL-22-a-b", "pass"], ["perf/RPL-1-a", "pass"], ["build/RPL-1-a", "pass"], ["revert/RPL-1-a", "pass"], ["style/RPL-1-a", "pass"], ["dev", "pass"], ["main", "pass"], ["master", "pass"], ["develop", "pass"],
  ["claude/foo", "warn"],
  ["RPL-387-x", "deny"], ["feature/RPL-1-a", "deny"], ["feat/rpl-1-a", "deny"], ["feat/RPL-1-A_b", "deny"], ["review/x", "deny"],
];
const nameFailures = [];
for (const [name, expected] of nameFixtures) {
  const verdict = branchNameVerdict(name);
  const actual = verdict === null ? "pass" : verdict.warn ? "warn" : "deny";
  if (actual !== expected) nameFailures.push(`${name}: expected ${expected}, got ${actual}`);
}
// PreToolUse: a non-matching new branch is denied on push and PR create; a claude/ branch only gets a systemMessage warning.
const namePathCases = [
  ["push of keyless-name new branch denied", bash("git push -u origin feat/x"), { branch: "feat/RPL-166-ok", optedIn: true }, "deny"],
  ["PR create from review/x denied", bash("gh pr create --title 'RPL-392 t' --body b --head review/x"), { branch: "review/x", optedIn: true }, "deny"],
  ["claude/ PR create warns, not denied (cloud, strict rule is push-only)", bash("gh pr create --title 'RPL-392 t' --body b"), { branch: "claude/foo", optedIn: true, cloud: true }, "warn"],
  ["compliant PR create passes", bash("gh pr create --title 'RPL-392 t' --body b"), { branch: "feat/RPL-392-x", optedIn: true, cloud: false }, "pass"],
  ["not opted in and not cloud: name rule silent", bash("gh pr create --title 'RPL-392 t' --body b"), { branch: "review/x", optedIn: false, cloud: false }, "pass"],
];
for (const [label, event, options, expected] of namePathCases) {
  const decision = evaluatePreToolUse(event, options);
  const actual = denied(decision) ? "deny" : decision?.systemMessage ? "warn" : "pass";
  if (actual !== expected) nameFailures.push(`${label}: expected ${expected}, got ${actual} ${JSON.stringify(decision)}`);
}
// RPL-392: an unquoted output redirection is not a push argument. [command, verdict of this guard]. Protected branches and --force
// belong to push-guard, so those rows are checked with both guards ("either guard denies" is what the user gets).
const redirectPush = "git push -u origin HEAD:feat/RPL-1-x";
const redirectAllowed = [
  // Refused before the fix.
  ...["2>&1", "> /tmp/o", ">/tmp/o", ">> /tmp/o", ">| /tmp/o", "2>/dev/null", "&> /tmp/o", "&>> /tmp/o", ">/tmp/o 2>&1", "2>&1 | tail -3", "> '/tmp/a b'"].map(tail => `${redirectPush} ${tail}`),
  `${redirectPush}>/tmp/o`,
  "git push 2>&1 -u origin HEAD:feat/RPL-1-x",
  "git push -u origin 2>/dev/null HEAD:feat/RPL-1-x",
  `bash -c '${redirectPush} 2>&1'`,
  // --force-with-lease on a work branch stays the allowed rewrite path.
  ...["2>&1", ">| /tmp/o", "&> /tmp/o"].map(tail => `git push --force-with-lease=feat/RPL-1-x:${"a".repeat(40)} origin HEAD:feat/RPL-1-x ${tail}`),
  `git push --force-with-lease=feat/RPL-1-x:${"a".repeat(40)}>/tmp/o origin HEAD:feat/RPL-1-x`,
  // Passed before the fix only because the guard did not see a push at all; now it is seen and judged.
  `2>&1 ${redirectPush}`, `> /tmp/o ${redirectPush}`, "git 2>&1 push -u origin HEAD:feat/RPL-1-x",
  ...["10>/tmp/o", "{fd}>/tmp/o", "10>&1"].flatMap(fd => [`${fd} ${redirectPush}`, `git ${fd} push -u origin HEAD:feat/RPL-1-x`]),
  // An input redirection is not a push argument either, wherever it stands.
  ...["</dev/null", "< /dev/null", "<&3", "<<< x", "<&-"].flatMap(input => [`${redirectPush} ${input}`, `${input} ${redirectPush}`]),
  `${redirectPush} </dev/null 2>&1 | tail -3`,
  // An expansion outside the destination name is not a branch name.
  "git push -u $REMOTE HEAD:feat/RPL-1-x", "git push origin $SHA:feat/RPL-1-x", "echo $X 10>o", "gh pr view $X 2>&1 | tail -3",
];
const redirectDenied = [
  // Protected branches, keyless names, force, --no-verify.
  "git push origin master 2>&1", "git push origin HEAD:main > x", "git push origin HEAD:dev &> x", "bash -c 'git push origin master 2>&1'",
  "git push origin feat/x 2>&1", `${redirectPush} --force 2>&1`, "git push -f origin HEAD:feat/RPL-1-x > x",
  "git push --no-verify origin HEAD:feat/RPL-1-x 2>&1", "2>&1 git push --no-verify origin HEAD:feat/RPL-1-x", "eval git push --no-verify origin feat/RPL-1-x '2>&1'",
  // Force push with a redirection glued to an option or placed first: push-guard must see the option (it missed these before).
  "git push origin HEAD:feat/RPL-1-x --force>/dev/null 2>&1", "git push >| o --force origin HEAD:feat/RPL-1-x", "git push origin>|o +HEAD:feat/RPL-1-x",
  "git push >|o -f origin HEAD:feat/RPL-1-x", "git push --force&> o origin HEAD:feat/RPL-1-x", "git push -f>o origin HEAD:feat/RPL-1-x",
  "git push origin +HEAD:feat/RPL-1-x>o", "2>&1 git push --force origin HEAD:feat/RPL-1-x", ">|o git push -f origin HEAD:feat/RPL-1-x", "git >|o push --force origin HEAD:feat/RPL-1-x",
  "git push --mirror>o origin", "git push >|o --all origin", "git push >|o --delete origin master", "git push >|o origin :main",
  // An unknown program with an expansion in the file name stays refused.
  "$CMD > $F",
  // A redirection before the subcommand used to hide the push (FAIL->PASS).
  "> x git push origin master", "2>&1 git push origin HEAD:main", "git 2>&1 push origin master", "> x git push origin feat/x", "git 2>&1 push origin feat/x",
  // The same for an input redirection (FAIL->PASS), and shortened long options.
  ...["</dev/null", "< /dev/null", "<<<x", "10<x", "{fd}<x", "<>x"].flatMap(input => [`${input} git push origin feat/x`, `git ${input} push origin feat/x`, `${input} git push -f origin HEAD:feat/RPL-1-x`]),
  `git push --force</dev/null origin HEAD:feat/RPL-1-x`, `${redirectPush} </dev/null feat/x`, `${redirectPush} < $F`, `${redirectPush} <`, `${redirectPush} < <(cat x) master`,
  `${redirectPush} '</dev/null'`, "xargs git push origin HEAD:feat/RPL-1-x <<< --force",
  ...["--forc", "--mir", "--al", "--bran"].map(option => `git push ${option} origin HEAD:feat/RPL-1-x`),
  // Quoted or escaped `>` is part of the name.
  "git push origin 'HEAD:x>y'", "git push origin 'HEAD:feat/RPL-1-x>y'", 'git push origin "HEAD:feat/RPL-1-x>y"', "git push origin HEAD:feat/RPL-1-x\\>y", `${redirectPush} '2>&1'`,
  // No refspec left: judged as an implicit push.
  "git push origin > x", "git push > x",
  // Expansion in the file name, or a redirection this parser does not settle.
  `${redirectPush} > $F`, `${redirectPush} > "$F"`, `${redirectPush} > $(date)`, `${redirectPush} > \`date\``, `${redirectPush} > $(git push origin master)`,
  `> $F ${redirectPush}`, "git > $F push origin feat/x", `${redirectPush} >`, `${redirectPush} > >(tee log) master`, `${redirectPush} {fd}>x`, `${redirectPush} <> x`,
  // A second push or refspec behind the redirection.
  `${redirectPush} 2>&1; git push origin master`, `${redirectPush} 2>&1 && git push origin feat/x`, `${redirectPush} 2>&1 | git push origin master`, `${redirectPush} >x&git push origin master`,
  `${redirectPush} master 2>&1`, `${redirectPush} 2>&1 feat/x`, `${redirectPush} > x feat/x`,
  // A digit is a file descriptor only when it is bare and touches the operator.
  "git push origin 2 > x", "git push origin 2>x", `${redirectPush} 2 > x`, `${redirectPush} '2'>x`, `${redirectPush} \\2>x`, `${redirectPush} 22>x`, "git push origin feat/x2>/dev/null",
  // A descriptor of two or more digits, or a named one, before the subcommand used to hide the push (FAIL->PASS).
  ...["10>x", "{fd}>x", "10>&1"].flatMap(fd => [`${fd} git push origin feat/x`, `git ${fd} push origin feat/x`, `A=1 ${fd} git push -f origin feat/RPL-1-x`]),
  `10>$F ${redirectPush}`, `${redirectPush} 10>x`,
  // An expansion in the destination made the git lookup throw, and the fault allowed the push (FAIL->PASS).
  "git push origin HEAD:feat/RPL-1-$X", "git push origin feat/RPL-1-`date`", "git push origin $X", "git push origin --delete feat/RPL-1-$X", "git push $REMOTE feat/x",
];
// The same list as test-push-guard.mjs. Each guard must refuse it alone: one guard's refusal must not hide a gap in the other.
const xargsInput = JSON.parse(readFileSync(path.join(root, "scripts", "fixtures", "push-guard-xargs-input.json"), "utf8"));
for (const cloud of [false, true]) {
  const options = { branch: "feat/RPL-1-x", optedIn: true, cloud };
  for (const command of xargsInput) if (!denied(jiraPreToolUsePayload(bash(command), { options }))) nameFailures.push(`xargs input (cloud=${cloud}) must be denied by this guard: ${command}`);
  // jiraPreToolUsePayload is the hook path: an internal fault there allows the call, so a throw counts as "not denied".
  const refused = command => denied(jiraPreToolUsePayload(bash(command), { options })) || denied(evaluatePushGuard(bash(command), { resolveBranch: () => "feat/RPL-1-x" }));
  // The refusal is a decision with guidance, not a guard fault.
  const expanded = jiraPreToolUsePayload(bash("git push origin HEAD:feat/RPL-1-$X"), { options });
  if (!denied(expanded) || !/리터럴 브랜치 이름/u.test(expanded.hookSpecificOutput.permissionDecisionReason)) nameFailures.push(`expanded name (cloud=${cloud}): ${JSON.stringify(expanded)}`);
  for (const command of ["git push $FLAGS origin HEAD:feat/RPL-1-x", "git push $REMOTE feat/x", "git push $REMOTE"]) {
    const reason = jiraPreToolUsePayload(bash(command), { options })?.hookSpecificOutput?.permissionDecisionReason ?? "";
    if (!/셸 변수·치환이 있어 대상을 확정할 수 없습니다/u.test(reason)) nameFailures.push(`expansion note (cloud=${cloud}): ${command}: ${reason}`);
  }
  for (const command of redirectAllowed) if (refused(command)) nameFailures.push(`redirect (cloud=${cloud}) must pass: ${command}`);
  for (const command of redirectDenied) if (!refused(command)) nameFailures.push(`redirect (cloud=${cloud}) must be denied: ${command}`);
}
// RPL-392 review regressions: exact remote-tracking match, tag targets, deletions, fail-closed unknown names.
const gitRx = (dir, ...args) => spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
const regressionFailures = [];
const suffixRepo = makeRepo("rpl392-suffix", "feat/RPL-392-suffix");
gitRx(suffixRepo, "update-ref", "refs/remotes/origin/release/hotfix-RPL-392", "HEAD");
{
  // A remote branch `release/hotfix` must not make a new `hotfix` count as existing.
  const decision = evaluatePreToolUse(inRepo(suffixRepo, "git push origin hotfix-RPL-392"), realOptions);
  if (!denied(decision) || !/브랜치 이름 규칙 위반 \(RPL-392\)/u.test(decision.hookSpecificOutput.permissionDecisionReason)) {
    regressionFailures.push(`suffix bypass: expected RPL-392 naming deny, got ${JSON.stringify(decision)}`);
  }
}
const exactRepo = makeRepo("rpl392-exact", "feat/RPL-392-exact");
gitRx(exactRepo, "update-ref", "refs/remotes/origin/hotfix-RPL-392", "HEAD");
{
  // Exact existing remote branch with a non-matching name: warned, not denied.
  const decision = evaluatePreToolUse(inRepo(exactRepo, "git push origin hotfix-RPL-392"), realOptions);
  if (denied(decision) || !/기존 원격 브랜치 갱신 경고/u.test(decision?.systemMessage ?? "")) {
    regressionFailures.push(`exact update: expected warning only, got ${JSON.stringify(decision)}`);
  }
}
{
  // Same name on a remote other than the push target does not count as existing.
  gitRx(exactRepo, "update-ref", "refs/remotes/upstream/other-RPL-392", "HEAD");
  const decision = evaluatePreToolUse(inRepo(exactRepo, "git push origin other-RPL-392"), realOptions);
  if (!denied(decision) || !/브랜치 이름 규칙 위반 \(RPL-392\)/u.test(decision.hookSpecificOutput.permissionDecisionReason)) {
    regressionFailures.push(`other remote: expected new-branch naming deny, got ${JSON.stringify(decision)}`);
  }
}
const tagRepo = makeRepo("rpl392-tag", "feat/RPL-392-tag");
gitRx(tagRepo, "tag", "RPL-392-v1");
gitRx(tagRepo, "tag", "v1.0");
{
  const keyed = evaluatePreToolUse(inRepo(tagRepo, "git push origin RPL-392-v1"), realOptions);
  if (denied(keyed)) regressionFailures.push(`tag with key denied: ${JSON.stringify(keyed)}`);
  const plain = evaluatePreToolUse(inRepo(tagRepo, "git push origin v1.0"), realOptions);
  if (/브랜치 이름 규칙 위반/u.test(plain?.hookSpecificOutput?.permissionDecisionReason ?? "")) {
    regressionFailures.push(`tag v1.0 named as branch: ${JSON.stringify(plain)}`);
  }
  const refForm = evaluatePreToolUse(inRepo(tagRepo, "git push origin refs/tags/v1.0"), realOptions);
  if (/브랜치 이름 규칙 위반/u.test(refForm?.hookSpecificOutput?.permissionDecisionReason ?? "")) {
    regressionFailures.push(`refs/tags/ form named as branch: ${JSON.stringify(refForm)}`);
  }
}
{
  // Deleting a remote branch carries no new name, so the naming rule does not apply to it.
  const decision = evaluatePreToolUse(inRepo(exactRepo, "git push origin :review-old-RPL-392"), realOptions);
  if (/브랜치 이름 규칙 위반/u.test(decision?.hookSpecificOutput?.permissionDecisionReason ?? "")) {
    regressionFailures.push(`deletion named as new branch: ${JSON.stringify(decision)}`);
  }
}
const detachedRepo = makeRepo("rpl392-detached", "feat/RPL-392-detached");
gitRx(detachedRepo, "checkout", "--detach", "-q");
{
  // Unreadable branch name (detached HEAD) fails closed.
  const decision = evaluatePreToolUse(inRepo(detachedRepo, "git push origin"), realOptions);
  if (!denied(decision)) regressionFailures.push(`detached HEAD push passed: ${JSON.stringify(decision)}`);
}
if (regressionFailures.length) {
  throw new Error(`RPL-392 regression cases:\n  ${regressionFailures.join("\n  ")}`);
}
if (nameFailures.length) {
  throw new Error(`RPL-392 branch-name cases:\n  ${nameFailures.join("\n  ")}`);
}
// RPL-392 (Ranikun enforcement scope). Each case is recorded, so one failure does not hide the others.
const rpl392Failures = [];
const rpl392Check = (label, fn) => {
  try { fn(); } catch (error) { rpl392Failures.push(`${label}: ${error.message}`); }
};
rpl392Check("owner allowlist", () => {
  assert.equal(isRanikunRepoSlug("ranikun-labs/oh-my-ai"), true);
  assert.equal(isRanikunRepoSlug("aixion1506/x"), true);
  assert.equal(isRanikunRepoSlug("ranikun-labs-evil/x"), false);
  assert.equal(isRanikunRepoSlug("acme/ranikun-labs"), false);
  assert.equal(isRanikunRepoSlug(null), false);
});
rpl392Check("enforced context", () => {
  assert.equal(isEnforcedContext({ optedIn: true, originSlug: "acme/x" }, false), true);
  assert.equal(isEnforcedContext({ optedIn: false, originSlug: "acme/x" }, true), false, "external repository excluded in cloud");
  assert.equal(isEnforcedContext({ optedIn: false, originSlug: "ranikun-labs/x" }, true), true, "cloud + Ranikun enforced without marker");
  assert.equal(isEnforcedContext({ optedIn: false, originSlug: "ranikun-labs/x" }, false), false, "local unmarked Ranikun not enforced");
});
rpl392Check("host-pinned slug", () => {
  assert.equal(slugFromRemoteUrl("https://github.com/ranikun-labs/x.git"), "ranikun-labs/x");
  assert.equal(slugFromRemoteUrl("git@github.com:ranikun-labs/x.git"), "ranikun-labs/x");
  assert.equal(slugFromRemoteUrl("ssh://git@github.com/ranikun-labs/x"), "ranikun-labs/x");
  assert.equal(slugFromRemoteUrl("https://evil.com/github.com/ranikun-labs/x"), null, "path containing github.com is not the host");
  assert.equal(slugFromRemoteUrl("https://evilgithub.com/ranikun-labs/x"), null, "longer host is not github.com");
  assert.equal(slugFromRemoteUrl("git@github-work:acme-work/repo.git"), null);
});
rpl392Check("strict claude verdict", () => {
  assert.ok(branchNameVerdict("claude/foo", { strictClaude: true }).deny, "Ranikun new claude/* is denied");
  assert.ok(branchNameVerdict("claude/foo").warn, "default stays a warning");
});
// Real checkouts with an origin, judged in cloud mode (no marker). Each one is removed after its case.
const rpl392Repo = (label, origin, branch) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), `rpl392-${label}-`));
  spawnSync("git", ["init", "-q", "-b", branch, dir], { encoding: "utf8" });
  spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"], { encoding: "utf8" });
  spawnSync("git", ["-C", dir, "remote", "add", "origin", origin], { encoding: "utf8" });
  return dir;
};
const cloudPushIn = (dir, command) => evaluatePreToolUse({ tool_name: "Bash", tool_input: { command }, cwd: dir }, { cloud: true });
const rpl392Dirs = [];
const repoCase = (label, origin, branch, expectDenied) => rpl392Check(label, () => {
  const dir = rpl392Repo(label.replace(/\W+/gu, "-"), origin, branch);
  rpl392Dirs.push(dir);
  const decision = cloudPushIn(dir, `git push -u origin ${branch}`);
  assert.equal(denied(decision), expectDenied, JSON.stringify(decision));
});
repoCase("external repo in cloud is excluded", "https://github.com/acme/x.git", "feat/no-ticket", false);
repoCase("evil path is not read as Ranikun", "https://evil.com/github.com/ranikun-labs/x.git", "feat/no-ticket", false);
repoCase("Ranikun cloud without marker denies keyless branch", "https://github.com/ranikun-labs/x.git", "feat/no-ticket", true);
repoCase("Ranikun cloud without marker denies new claude/* branch", "https://github.com/ranikun-labs/x.git", "claude/x", true);
repoCase("Ranikun cloud without marker passes compliant branch name", "https://github.com/ranikun-labs/x.git", "feat/RPL-392-x", false);
// RPL-392 review MAJOR-01: the port-qualified URLs are recognised (denied only when enforced, so external-name names are the control).
repoCase("port 443 URL is Ranikun (MAJOR-01)", "https://github.com:443/ranikun-labs/x.git", "feat/no-ticket", true);
repoCase("ssh port 22 URL is Ranikun (MAJOR-01)", "ssh://git@github.com:22/ranikun-labs/x.git", "feat/no-ticket", true);
// The PR-create owner comes from the named repository (-R / gh api path), not from the cwd checkout.
const prIn = (cwdOrigin, branch, command) => {
  const dir = rpl392Repo(`pr-${Math.random().toString(36).slice(2, 8)}`, cwdOrigin, branch);
  rpl392Dirs.push(dir);
  return evaluatePreToolUse({ tool_name: "Bash", tool_input: { command }, cwd: dir }, { cloud: true });
};
rpl392Check("gh -R names a Ranikun repo while cwd is external (MAJOR-01)", () => {
  const d = prIn("https://github.com/acme/x.git", "feat/RPL-392-x", 'gh -R ranikun-labs/other pr create --title "x"');
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("gh -R names an external repo while cwd is Ranikun (MAJOR-01)", () => {
  const d = prIn("https://github.com/ranikun-labs/x.git", "feat/RPL-392-x", 'gh -R acme/other pr create --title "x"');
  assert.equal(denied(d), false, JSON.stringify(d));
});
rpl392Check("gh api repos/<ranikun>/pulls from an external cwd is Ranikun (MAJOR-01)", () => {
  const d = prIn("https://github.com/acme/x.git", "feat/RPL-392-x", "gh api repos/ranikun-labs/x/pulls -f title=x -f head=feat/RPL-392-x -f base=master");
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("owner unknown (no origin) is enforced in cloud (MAJOR-01)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rpl392-noorigin-"));
  rpl392Dirs.push(dir);
  spawnSync("git", ["init", "-q", "-b", "feat/no-ticket", dir], { encoding: "utf8" });
  spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"], { encoding: "utf8" });
  const d = cloudPushIn(dir, "git push -u origin feat/no-ticket");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review MINOR-01: an existing claude/* branch is judged by its new commits (keyed = pass, keyless = block).
const claudeRepo = (tipMessage) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rpl392-claude-"));
  rpl392Dirs.push(dir);
  const commitIn = (message, file) => {
    writeFileSync(path.join(dir, file), file);
    spawnSync("git", ["-C", dir, "add", file], { encoding: "utf8" });
    spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", message], { encoding: "utf8" });
  };
  spawnSync("git", ["init", "-q", "-b", "claude/x", dir], { encoding: "utf8" });
  commitIn("RPL-392 base", "a.txt");
  spawnSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/ranikun-labs/x.git"], { encoding: "utf8" });
  spawnSync("git", ["-C", dir, "update-ref", "refs/remotes/origin/claude/x", "HEAD"], { encoding: "utf8" });
  commitIn(tipMessage, "b.txt");
  return dir;
};
rpl392Check("existing claude/* branch with a keyed new commit passes (MINOR-01)", () => {
  const d = cloudPushIn(claudeRepo("RPL-392 work"), "git push -u origin claude/x");
  assert.equal(denied(d), false, JSON.stringify(d));
});
rpl392Check("existing claude/* branch with a keyless new commit is blocked (MINOR-01)", () => {
  const d = cloudPushIn(claudeRepo("keyless work"), "git push -u origin claude/x");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review MAJOR-02: the CI key check is the guard's findRplKeys. The test runs the node line of the real workflow file.
rpl392Check("key contract boundary values (MAJOR-02)", () => {
  assert.equal(findRplKeys("RPL-0").size, 0, "RPL-0 is not a key");
  assert.equal(findRplKeys("XRPL-123").size, 0, "XRPL-123 is not a key");
  assert.equal(findRplKeys("RPL-123abc").size, 0, "RPL-123abc is not a key");
  assert.equal(findRplKeys("rpl-123").size, 1, "lower case is a key (shared contract is case-insensitive)");
  assert.equal(findRplKeys("feat/RPL-392-x").size, 1);
});
rpl392Check("CI workflow key line follows the guard contract (MAJOR-02)", () => {
  const yml = readFileSync(path.join(root, ".github/workflows/pr-key-check.yml"), "utf8");
  const line = yml.split("\n").map(l => l.trim()).find(l => l.startsWith("node --input-type=module -e "));
  assert.ok(line, "workflow node line present");
  const run = (title, head) => spawnSync("sh", ["-c", line], { cwd: root, encoding: "utf8", env: { ...process.env, PR_TITLE: title, HEAD_REF: head } });
  for (const [title, head, expectStatus, label] of [
    ["RPL-0", "feat/x", 1, "RPL-0"],
    ["XRPL-123", "feat/x", 1, "XRPL-123"],
    ["RPL-123abc", "feat/x", 1, "RPL-123abc"],
    ["fix: x", "feat/x", 1, "no key anywhere"],
    ["fix: x", "rpl-123", 0, "lower-case key in head branch"],
    ["fix: RPL-123", "feat/x", 0, "key in title"],
  ]) {
    const r = run(title, head);
    assert.equal(r.status, expectStatus, `${label}: ${r.stdout}${r.stderr}`);
  }
});
// RPL-392 review round 2 (MAJOR-01): the push owner is the remote the push targets (its URL), not origin.
const RANIKUN_URL = "https://github.com/ranikun-labs/x.git";
const ACME_URL = "https://github.com/acme/x.git";
const commitInRepo = (dir, message, file) => {
  writeFileSync(path.join(dir, file), file);
  gitIn(dir, "add", file);
  gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", message);
};
const newPushRepo = (branch, remotes) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rpl392-remote-"));
  rpl392Dirs.push(dir);
  spawnSync("git", ["init", "-q", "-b", branch, dir], { encoding: "utf8" });
  commitInRepo(dir, "RPL-392 base", "a.txt");
  for (const [name, url] of Object.entries(remotes)) gitIn(dir, "remote", "add", name, url);
  return dir;
};
rpl392Check("push to a Ranikun remote is enforced although origin is external (round 2 FAIL->PASS)", () => {
  const dir = newPushRepo("claude/x", { origin: ACME_URL, "ranikun-remote": RANIKUN_URL });
  commitInRepo(dir, "keyless work", "b.txt");
  const d = cloudPushIn(dir, "git push ranikun-remote claude/x");
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("push to an external remote is not enforced although origin is Ranikun (round 2 FAIL->PASS)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: RANIKUN_URL, "acme-remote": ACME_URL });
  const d = cloudPushIn(dir, "git push acme-remote feat/no-ticket");
  assert.equal(denied(d), false, JSON.stringify(d));
});
// RPL-392 review round 2 (MINOR-01): the base is the target remote's own tracking ref. A keyless commit B that is recorded only
// under another remote's ref is new for this push. The keyed commit C after it does not hide B.
rpl392Check("keyless commit recorded only under another remote's ref is checked (round 2 FAIL->PASS)", () => {
  const dir = newPushRepo("claude/x", { origin: RANIKUN_URL });
  gitIn(dir, "update-ref", "refs/remotes/origin/claude/x", "HEAD");
  commitInRepo(dir, "keyless work", "b.txt");
  gitIn(dir, "update-ref", "refs/remotes/other/claude/x", "HEAD");
  commitInRepo(dir, "RPL-392 work", "c.txt");
  const d = cloudPushIn(dir, "git push origin claude/x");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 3 (MAJOR-01): the push remote is resolved once and drives the owner, strictClaude and the remote-tracking checks.
// Without a remote argument Git's own choice applies: branch.<b>.pushRemote, here set to a Ranikun remote while origin is external.
rpl392Check("push without a remote follows branch.<b>.pushRemote (Ranikun) though origin is external (round 3 FAIL->PASS)", () => {
  const dir = newPushRepo("claude/x", { origin: ACME_URL, "ranikun-remote": RANIKUN_URL });
  gitIn(dir, "config", "branch.claude/x.pushRemote", "ranikun-remote");
  gitIn(dir, "config", "push.default", "current"); // RPL-392 round 5: @{push} needs push.default and the remote-tracking ref
  gitIn(dir, "update-ref", "refs/remotes/ranikun-remote/claude/x", "HEAD");
  commitInRepo(dir, "keyless work", "b.txt");
  const d = cloudPushIn(dir, "git push");
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("push without a remote to a pushRemote that is external is not enforced although origin is Ranikun (round 3)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: RANIKUN_URL, "acme-remote": ACME_URL });
  gitIn(dir, "config", "branch.feat/no-ticket.pushRemote", "acme-remote");
  gitIn(dir, "config", "push.default", "current"); // RPL-392 round 5: @{push} needs push.default and the remote-tracking ref
  gitIn(dir, "update-ref", "refs/remotes/acme-remote/feat/no-ticket", "HEAD");
  const d = cloudPushIn(dir, "git push");
  assert.equal(denied(d), false, JSON.stringify(d));
});
// RPL-392 review round 3 (MAJOR-02): a remote-tracking base must be a real remote ref. A tag with the same name is not one (fail closed).
rpl392Check("tag named like the remote-tracking base does not stand in for it (round 3, fail closed)", () => {
  const dir = newPushRepo("claude/x", { origin: ACME_URL });
  commitInRepo(dir, "keyless work", "b.txt");
  gitIn(dir, "tag", "claude/x", "HEAD");
  const d = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "git push origin claude/x" }, cwd: dir }, { optedIn: true, cloud: false });
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 3 (MAJOR-02): refspec src:dst. The name rule reads dst; the new commits are src's, minus dst's tracking ref.
rpl392Check("src:claude/x keyless source commit is checked (round 3 FAIL->PASS)", () => {
  const dir = newPushRepo("work", { origin: RANIKUN_URL });
  gitIn(dir, "update-ref", "refs/remotes/origin/claude/x", "HEAD");
  commitInRepo(dir, "keyless work", "b.txt");
  const d = cloudPushIn(dir, "git push origin work:claude/x");
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("src:claude/x keyed source commit passes (round 3 control)", () => {
  const dir = newPushRepo("work", { origin: RANIKUN_URL });
  gitIn(dir, "update-ref", "refs/remotes/origin/claude/x", "HEAD");
  commitInRepo(dir, "RPL-392 work", "b.txt");
  const d = cloudPushIn(dir, "git push origin work:claude/x");
  assert.equal(denied(d), false, JSON.stringify(d));
});
// RPL-392 review round 4 (MAJOR-01): an implicit push takes its destination from @{push}. With push.default=upstream the destination is
// the upstream branch (claude/x), not the local name (feat/RPL-392-work, keyed).
rpl392Check("implicit push.default=upstream judges the upstream destination claude/x (round 4 FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  gitIn(dir, "update-ref", "refs/remotes/origin/claude/x", "HEAD");
  gitIn(dir, "config", "branch.feat/RPL-392-work.remote", "origin");
  gitIn(dir, "config", "branch.feat/RPL-392-work.merge", "refs/heads/claude/x");
  gitIn(dir, "config", "push.default", "upstream");
  commitInRepo(dir, "keyless work", "b.txt");
  const d = cloudPushIn(dir, "git push");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 4 (fail closed): an implicit push whose destination Git does not report (detached HEAD) is refused.
rpl392Check("implicit push with no reported destination is refused (round 4, fail closed)", () => {
  const dir = newPushRepo("feat/RPL-392-detached", { origin: RANIKUN_URL });
  gitIn(dir, "checkout", "--detach", "-q");
  const d = cloudPushIn(dir, "git push origin");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 4 (MAJOR-02): a source name that is both a branch and a tag is ambiguous. refs/heads/work = B (keyless),
// refs/tags/work = C (keyed). Git would pick the tag, so the push is refused.
rpl392Check("ambiguous source work (branch B keyless, tag C keyed) is refused (round 4 FAIL->PASS)", () => {
  const dir = newPushRepo("work", { origin: RANIKUN_URL });
  gitIn(dir, "update-ref", "refs/remotes/origin/claude/x", "HEAD");
  commitInRepo(dir, "keyless work", "b.txt");
  const headOf = () => spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const shaB = headOf();
  commitInRepo(dir, "RPL-392 work", "c.txt");
  const shaC = headOf();
  gitIn(dir, "tag", "work", shaC);
  gitIn(dir, "update-ref", "refs/heads/work", shaB);
  const d = cloudPushIn(dir, "git push origin work:claude/x");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 4 (D-m01): a tag named exactly like the short tracking name origin/claude/x. The exact tracking ref decides.
rpl392Check("tag refs/tags/origin/claude/x without a tracking ref is refused (round 4, fail closed)", () => {
  const dir = newPushRepo("claude/x", { origin: ACME_URL });
  gitIn(dir, "tag", "origin/claude/x", "HEAD");
  commitInRepo(dir, "keyless work", "b.txt");
  const d = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "git push origin claude/x" }, cwd: dir }, { optedIn: true, cloud: false });
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("same tag with the exact tracking ref and a keyed new commit passes (round 4 control)", () => {
  const dir = newPushRepo("claude/x", { origin: ACME_URL });
  gitIn(dir, "tag", "origin/claude/x", "HEAD");
  gitIn(dir, "update-ref", "refs/remotes/origin/claude/x", "HEAD");
  commitInRepo(dir, "RPL-392 work", "b.txt");
  const d = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "git push origin claude/x" }, cwd: dir }, { optedIn: true, cloud: false });
  assert.equal(denied(d), false, JSON.stringify(d));
});
// RPL-392 round 5 (fail closed, separate): an implicit push on a branch with no upstream is refused, even with a keyed name.
// Git itself has no destination for it, so the guard does not guess one.
rpl392Check("implicit push on a branch with no upstream is refused (round 5, fail closed)", () => {
  const dir = newPushRepo("feat/RPL-392-noupstream", {});
  const d = cloudPushIn(dir, "git push -u origin");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 6 (MAJOR-01): an implicit push is judged by @{push} only when Git sends exactly that branch.
// Fixture: a Ranikun origin with an upstream on a keyed branch. The keyed name lets the old code allow the push.
const upstreamFixture = (dir, branch) => {
  gitIn(dir, "update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  gitIn(dir, "config", `branch.${branch}.remote`, "origin");
  gitIn(dir, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
};
rpl392Check("implicit push under push.default=matching is refused (MAJOR-01 round 6, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  gitIn(dir, "config", "push.default", "matching");
  const d = cloudPushIn(dir, "git push");
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("explicit remote with remote.<r>.push refspec is refused for an implicit push (MAJOR-01 round 6, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL, other: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  gitIn(dir, "config", "remote.other.push", "refs/heads/feat/RPL-392-work:refs/heads/feat/RPL-392-other");
  const d = cloudPushIn(dir, "git push other");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 round 8 (intended change): was an implicit push allowed through @{push}. A managed push now names its refspec, so this
// control uses the explicit form. The implicit form is refused (see the implicit-refusal tests below).
rpl392Check("explicit push with upstream fixture stays allowed (MAJOR-01 round 6 regression, round 8 explicit form)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  const d = cloudPushIn(dir, "git push origin feat/RPL-392-work");
  assert.equal(denied(d), false, JSON.stringify(d));
});
// RPL-392 review round 7 (N-01): a command-line config override (-c, --config-env) can change push.default or remote.<r>.push for
// the call, which the config-based @{push} judgement cannot see. An enforced push with any such option is refused.
rpl392Check("git -c push.default=matching push is refused (N-01 round 7, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  const d = cloudPushIn(dir, "git -c push.default=matching push");
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("git -c remote.origin.push=... push is refused (N-01 round 7, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  const d = cloudPushIn(dir, "git -c remote.origin.push=HEAD:refs/heads/claude/zz push");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 round 8 (intended change): the control uses the explicit refspec form, because an implicit managed push is refused now.
rpl392Check("push without any -c option stays allowed (N-01 round 7 control, round 8 explicit form)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  const d = cloudPushIn(dir, "git push origin feat/RPL-392-work");
  assert.equal(denied(d), false, JSON.stringify(d));
});
// RPL-392 review round 6 (D-m01): a tag named like the full tracking ref must not stand in for the missing base.
// The tip is keyed, so a wrong base would let the push through; the correct answer is a refusal (fail closed).
rpl392Check("tag named refs/remotes/origin/claude/x is not the tracking base (D-m01 round 6, fail closed)", () => {
  const dir = newPushRepo("claude/x", { origin: ACME_URL });
  gitIn(dir, "tag", "refs/remotes/origin/claude/x", "HEAD");
  commitInRepo(dir, "RPL-392 keyed tip", "k.txt");
  const d = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "git push origin claude/x" }, cwd: dir }, { optedIn: true, cloud: false });
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("exact tracking base with the same keyed tip is allowed (D-m01 round 6 control)", () => {
  const dir = newPushRepo("claude/x", { origin: ACME_URL });
  gitIn(dir, "update-ref", "refs/remotes/origin/claude/x", "HEAD");
  commitInRepo(dir, "RPL-392 keyed tip", "k.txt");
  const d = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "git push origin claude/x" }, cwd: dir }, { optedIn: true, cloud: false });
  assert.equal(denied(d), false, JSON.stringify(d));
});
// RPL-392 review round 6 (D-m02): a full SHA source is resolved to its commit and judged like a branch source.
const headShaOf = dir => spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
rpl392Check("full SHA source with a keyed new commit is allowed (D-m02 round 6, FAIL->PASS)", () => {
  const dir = newPushRepo("claude/x", { origin: RANIKUN_URL });
  gitIn(dir, "update-ref", "refs/remotes/origin/claude/x", "HEAD");
  commitInRepo(dir, "RPL-392 keyed tip", "k.txt");
  const d = cloudPushIn(dir, `git push origin ${headShaOf(dir)}:claude/x`);
  assert.equal(denied(d), false, JSON.stringify(d));
});
rpl392Check("full SHA source with a keyless new commit is refused (D-m02 round 6 control)", () => {
  const dir = newPushRepo("claude/x", { origin: RANIKUN_URL });
  gitIn(dir, "update-ref", "refs/remotes/origin/claude/x", "HEAD");
  commitInRepo(dir, "keyless work", "k2.txt");
  const d = cloudPushIn(dir, `git push origin ${headShaOf(dir)}:claude/x`);
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 8 (R7-01): a repository alias that starts with a git global option is unknown and refused.
rpl392Check("alias that starts with -c push.default=matching is refused (R7-01 round 8, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  gitIn(dir, "config", "alias.pm", "-c push.default=matching push");
  const d = cloudPushIn(dir, "git pm origin feat/RPL-392-work");
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("alias that starts with -c core.hooksPath disables nothing (R7-01 round 8, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  gitIn(dir, "config", "alias.hk", "-c core.hooksPath=/dev/null push");
  const d = cloudPushIn(dir, "git hk origin feat/RPL-392-work");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 8 (R7-01): an alias defined on the command line is not in the repository config, so it is refused.
rpl392Check("-c alias.* defined on the command line is refused (R7-01 round 8, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  const d = cloudPushIn(dir, "git -c alias.pm=push pm origin feat/RPL-392-work");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 8 (R7-02): a changed HOME or XDG_CONFIG_HOME picks another global .gitconfig the guard does not read.
rpl392Check("HOME prefix on an explicit managed push is refused (R7-02 round 8, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  const d = cloudPushIn(dir, "HOME=/tmp/rpl392-home git push origin feat/RPL-392-work");
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("export HOME before an explicit managed push is refused (R7-02 round 8, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  const d = cloudPushIn(dir, "export HOME=/tmp/rpl392-home && git push origin feat/RPL-392-work");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 8 (regression, normal flows that must keep working).
rpl392Check("external repository push stays allowed, explicit and implicit (round 8 regression)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: ACME_URL });
  upstreamFixture(dir, "feat/no-ticket");
  const explicit = cloudPushIn(dir, "git push origin feat/no-ticket");
  assert.equal(denied(explicit), false, JSON.stringify(explicit));
  const implicit = cloudPushIn(dir, "git push");
  assert.equal(denied(implicit), false, JSON.stringify(implicit));
});
rpl392Check("first push of a new managed branch needs no PR title (round 8 regression)", () => {
  const dir = newPushRepo("feat/RPL-392-first", { origin: RANIKUN_URL });
  const d = cloudPushIn(dir, "git push -u origin feat/RPL-392-first");
  assert.equal(denied(d), false, JSON.stringify(d));
});
rpl392Check("read-only git status in a managed repo is not restricted (round 8 regression)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  const d = cloudPushIn(dir, "git status");
  assert.equal(denied(d), false, JSON.stringify(d));
});
// RPL-392 review round 9 (R7-02): a shell or eval started under a changed environment cannot pass that environment to its nested git call.
rpl392Check("nested bash -c push under HOME change is refused (R9, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  const d = cloudPushIn(dir, "HOME=/tmp/rpl392-home bash -c 'git push origin feat/RPL-392-work'");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 9 (R7-02): an external owner gives no exemption while HOME or a GIT_SSH variable changes the push.
rpl392Check("external push under HOME change is refused (R9, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: ACME_URL });
  const d = cloudPushIn(dir, "HOME=/tmp/rpl392-home git push origin feat/no-ticket");
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("external push under GIT_SSH_COMMAND is refused (R9, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: ACME_URL });
  const d = cloudPushIn(dir, "GIT_SSH_COMMAND=ssh git push origin feat/no-ticket");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 9 (R7-01): after a directory change, an alias cannot be read, so a non-read-only subcommand is unknown.
rpl392Check("alias run after cd in a managed repo is refused (R9, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  gitIn(dir, "config", "alias.pm", "push");
  const d = cloudPushIn(dir, `cd ${dir} && git pm origin feat/RPL-392-work`);
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("read-only git status after cd is not restricted (R9 control)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  const d = cloudPushIn(dir, `cd ${dir} && git status`);
  assert.equal(denied(d), false, JSON.stringify(d));
});
// RPL-392 review round 9 (D-m01): several branches in one push are refused in a managed repository.
rpl392Check("git push --all in a managed repo is refused (R9)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  const d = cloudPushIn(dir, "git push --all origin");
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("git push --mirror in a managed repo is refused (R9)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  const d = cloudPushIn(dir, "git push --mirror origin");
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("wildcard refspec in a managed repo is refused (R9)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  upstreamFixture(dir, "feat/RPL-392-work");
  const d = cloudPushIn(dir, "git push origin 'refs/heads/feat/RPL-392-*:refs/heads/feat/RPL-392-*'");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 9 (R7-02 insteadOf): a URL remote that insteadOf may rewrite gives no external exemption in cloud sessions.
rpl392Check("URL push with insteadOf configured is refused in cloud, though the URL owner is external (R9, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: ACME_URL });
  gitIn(dir, "config", "url.https://github.com/ranikun-labs/x.insteadOf", ACME_URL);
  const d = cloudPushIn(dir, `git push ${ACME_URL} feat/RPL-392-work`);
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("URL push without insteadOf to an external owner stays allowed (R9 control)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: ACME_URL });
  const d = cloudPushIn(dir, `git push ${ACME_URL} feat/no-ticket`);
  assert.equal(denied(d), false, JSON.stringify(d));
});
// RPL-392 follow-up: a repository given as a variable is never judged as an external one.
rpl392Check("push --repo=<variable> is refused in cloud, though @{push} is external (FAIL->PASS)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: ACME_URL });
  upstreamFixture(dir, "feat/no-ticket");
  assert.equal(denied(cloudPushIn(dir, "git push")), false, "control: the implicit external push stays allowed");
  for (const option of ["--repo=$R", "--rep=$R"]) assert.equal(denied(cloudPushIn(dir, `git push ${option}`)), true, option);
  assert.equal(denied(cloudPushIn(dir, "git push --repo=origin")), false, "a literal external repository stays allowed");
  gitIn(dir, "remote", "add", "managed", RANIKUN_URL);
  assert.equal(denied(cloudPushIn(dir, "git push --repo origin managed feat/no-ticket")), true, "the positional repository is the real one");
  assert.equal(denied(cloudPushIn(dir, "git push --repo origin origin feat/no-ticket")), false, "the same name twice is clear");
});
rpl392Check("a kept redirection in the repository place is not an external repository (FAIL->PASS)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: RANIKUN_URL });
  for (const command of ["git push > /tmp/$F", "git push --no-verify </dev/null"]) assert.equal(denied(cloudPushIn(dir, command)), true, command);
  assert.equal(denied(cloudPushIn(dir, "xargs git push origin HEAD:feat/RPL-1-x 2>&1")), false);
});
rpl392Check("a shortened value option does not shift the repository word (FAIL->PASS)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: RANIKUN_URL });
  assert.equal(denied(cloudPushIn(dir, `git push --push-o ${ACME_URL} origin feat/no-ticket`)), true);
});
rpl392Check("variable repository from an opted-in cwd is judged by the cwd, not by the unopted -C repository (FAIL->PASS)", () => {
  const opted = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  mkdirSync(path.join(opted, ".oh-my-ai"), { recursive: true });
  writeFileSync(path.join(opted, ".oh-my-ai", "jira-tracking.enabled"), "");
  const other = newPushRepo("feat/no-ticket", { origin: ACME_URL });
  const run = (cwd, command) => denied(evaluatePreToolUse({ tool_name: "Bash", cwd, tool_input: { command } }, { cloud: false }));
  assert.equal(run(opted, `git -C ${other} push "$R" feat/no-ticket`), true);
  assert.equal(run(opted, `git -C ${other} push "$R" HEAD:feat/RPL-392-work`), false, "a compliant literal name stays allowed");
  assert.equal(run(opted, `git -C ${other} push origin feat/no-ticket`), false, "a literal external repository stays allowed");
  assert.equal(run(other, 'git push "$R" feat/no-ticket'), false, "an unopted cwd stays silent");
});
rpl392Check("a line too costly to judge is refused within the hook time (FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  for (const command of ["git push origin HEAD:feat/RPL-392-work;".repeat(2000), `git push origin ${"HEAD:feat/RPL-392-work ".repeat(4000)}`]) {
    const started = Date.now();
    const decision = jiraPreToolUsePayload({ tool_name: "Bash", cwd: dir, tool_input: { command } }, { options: { cloud: true } });
    assert.equal(denied(decision), true, JSON.stringify(decision));
    assert.ok(Date.now() - started < 4000, `${Date.now() - started}ms`);
  }
});
// RPL-392 review round 10 (R7-01): an alias after a directory change, or under a changed environment, has no fixed context. A cloud
// session refuses it even when the hook directory is an external repository.
rpl392Check("alias run after cd from an external cwd is refused in cloud (R10, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: ACME_URL });
  gitIn(dir, "config", "alias.pm", "push");
  const d = cloudPushIn(dir, `cd ${dir} && git pm origin feat/no-ticket`);
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 10 (R7-02): a changed environment in a nested shell, on a line, or on the command line refuses an external owner in cloud.
rpl392Check("nested shell under HOME change from an external cwd is refused in cloud (R10, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: ACME_URL });
  const d = cloudPushIn(dir, "HOME=/tmp/rpl392-home bash -c 'git push origin feat/no-ticket'");
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("export HOME before a push from an external cwd is refused in cloud (R10, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: ACME_URL });
  const d = cloudPushIn(dir, "export HOME=/tmp/rpl392-home && git push origin feat/no-ticket");
  assert.equal(denied(d), true, JSON.stringify(d));
});
rpl392Check("command-line -c push from an external cwd is refused in cloud (R10, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: ACME_URL });
  const d = cloudPushIn(dir, "git -c user.name=x push origin feat/no-ticket");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 10 (R7-02, -C): a managed target named with -C is refused under a changed environment, even from an external cwd.
rpl392Check("export HOME with -C into a managed repo from an external cwd is refused in cloud (R10, FAIL->PASS)", () => {
  const managed = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  const external = newPushRepo("feat/no-ticket", { origin: ACME_URL });
  const d = cloudPushIn(external, `export HOME=/tmp/rpl392-home && git -C ${managed} push origin feat/RPL-392-work`);
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392 review round 10 (regression): read-only commands and the normal flows keep their verdicts.
rpl392Check("read-only status after cd from an external cwd stays allowed in cloud (R10 regression)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: ACME_URL });
  const d = cloudPushIn(dir, `cd ${dir} && git status`);
  assert.equal(denied(d), false, JSON.stringify(d));
});
// RPL-392 review round 10 (R7-02, R10 review MAJOR): a push whose target cannot be resolved is refused in a cloud session from an external
// cwd. A tilde in -C is unresolved, so the target is unverified and does not take the environment-change path; the cwd's opt-in scope must not exempt it.
rpl392Check("unresolved push target from an external cwd is refused in cloud (R10 review, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/no-ticket", { origin: ACME_URL });
  const d = cloudPushIn(dir, "git -C ~/rpl392-none push origin feat/no-ticket");
  assert.equal(denied(d), true, JSON.stringify(d));
});
// RPL-392: a push run by a program the guard does not know, a git subtree push and a push fed by a pipe are judged by the same rules.
for (const command of ["setsid git push origin feat/no-ticket", "some-runner --opt v git push origin feat/no-ticket", "watch 'git push origin feat/no-ticket'", "trap 'git push origin feat/no-ticket' EXIT",
  "git subtree push --prefix=a origin feat/no-ticket", "echo feat/no-ticket | xargs git push origin", "git push origin HEAD:heads/feat/no-ticket"]) {
  rpl392Check(`carried push without a key is refused: ${command}`, () => {
    const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
    const d = cloudPushIn(dir, command);
    assert.equal(denied(d), true, JSON.stringify(d));
  });
}
for (const command of ["setsid git push -u origin feat/RPL-392-work", "git switch -c feat/RPL-392-new && git push -u origin HEAD:feat/RPL-392-new", "git subtree push --prefix=a origin feat/RPL-392-work", "git push origin @", "git push origin heads/feat/RPL-392-work",
  "grep -rn 'git push origin feat/no-ticket' docs", "echo git push origin feat/no-ticket", "some-runner --title 'git push origin 정리'", "git commit -m \"$(cat <<'E'\nfix the git push guard\nE\n)\""]) {
  rpl392Check(`keyed push or plain text is allowed: ${command}`, () => {
    const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
    const d = cloudPushIn(dir, command);
    assert.equal(denied(d), false, JSON.stringify(d));
  });
}
// RPL-392: a query stays allowed when only the directory is unknown. The arguments decide, not the subcommand name.
const QUERIES = ["branch", "branch --show-current", "branch -a -v", "branch --list 'feat/*'", "branch -r --contains HEAD", "branch --merged main", "remote -v", "remote get-url origin",
  "worktree list --porcelain", "stash list", "config --get remote.origin.url", "tag", "tag -l 'v*'", "tag --contains HEAD", "fetch", "fetch origin", "fetch origin main", "fetch -q origin main"];
const WRITES = ["branch new-name", "branch -v new-name", "branch --show-current -D x", "branch -d x", "branch -D x", "branch -m x y", "branch -M y", "branch -f x HEAD", "branch --format=x new-name", "branch --list --unknown",
  "branch -u origin/main", "branch --edit-description", "remote add o url", "remote set-url origin url", "remote remove origin", "remote update", "worktree add ../w", "worktree remove ../w", "worktree prune",
  "stash", "stash pop", "stash drop", "stash clear", "stash list --output=f", "config user.name x", "config --unset a.b", "config --get a.b c d", "config -f x --get a.b", "tag v1", "tag -d v1", "tag -f v1", "tag --contains HEAD v1",
  "fetch origin main:main", "fetch origin +main", "fetch origin tag v1", "fetch -f origin main", "fetch --prune origin", "fetch --upload-pack=x origin", "fetch --all", "fetch ../other main", "fetch https://github.com/acme/x.git main"];
const UNKNOWN_DIRECTORY = { "after cd": (dir, args) => `cd ${dir} && git ${args}`, "variable -C": (dir, args) => `DIR=${dir}; git -C "$DIR" ${args}`,
  "variable -C in a loop": (dir, args) => `for d in ${dir}; do git -C "\${d}/." ${args}; done`, "after cd in a nested shell": (dir, args) => `cd ${dir} && bash -c "git ${args}"` };
for (const [where, wrap] of Object.entries(UNKNOWN_DIRECTORY)) {
  rpl392Check(`queries stay allowed, ${where} (FAIL->PASS)`, () => {
    const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
    assert.deepEqual(QUERIES.filter(args => denied(cloudPushIn(dir, wrap(dir, args)))), []);
  });
  rpl392Check(`writes and unlisted forms stay refused, ${where}`, () => {
    const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
    assert.deepEqual(WRITES.filter(args => !denied(cloudPushIn(dir, wrap(dir, args)))), []);
  });
}
rpl392Check("a query keeps the refusal when its words, program or environment are not settled", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  for (const command of ["cd D && git branch --list $X", "cd D && git branch --list \"$X\"", "git -C $DIR branch", "git -C \"$@\" branch", "git -C \"${A[@]}\" branch", "git -C $(pwd) branch", "git -C \"$DIR\" $X branch",
    "cd D && bash -c \"git -C $DIR branch\"", "export PATH=/x; cd D && git branch", "PATH=/x; cd D && git branch", "cd D && PATH=/x git branch", "cd D && GIT_EXEC_PATH=/x git branch", "cd D && GIT_CONFIG_COUNT=1 git branch",
    "cd D && HOME=/x git branch", "source ./env.sh && git branch", ". ./env.sh; cd D && git branch", "eval \"$X\"; cd D && git branch", "alias git=x; cd D && git branch", "cd D && $X && git branch",
    "cd D && git -c core.pager=x branch", "cd D && git --git-dir=\"$X\" branch", "cd D && git --exec-path=/x branch", "cd D && env git branch", "cd D && ./git branch", "cd D && echo x | xargs git branch"]) {
    assert.equal(denied(cloudPushIn(dir, command.replaceAll("D &&", `${dir} &&`))), true, command);
  }
});
// RPL-392 review: a line that redefines a command, or assigns an array element, keeps the refusal. The names do not matter.
rpl392Check("a query keeps the refusal when the line redefines commands (review, FAIL->PASS)", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  const allowed = ["BASH_CMDS[git]=/x", "BASH_CMDS[ git ]=/x", "BASH_CMDS['git']+=/x", "BASH_ALIASES[git]=x", "OTHER[a]=x", "git() { :; }", "git () { :; }", "git ( ) { :; }", "git()\n{ :; }", "other() { :; }", "cd() { :; }",
    "time alias git=x", "command -p alias git=x"].filter(before => !denied(cloudPushIn(dir, `${before}; cd ${dir} && git branch`)));
  allowed.push(...["env 'BASH_FUNC_git%%=() { :; }' bash -c", "bash -ic", "bash -lc", "sudo bash -c"].filter(shell => !denied(cloudPushIn(dir, `${shell} 'cd ${dir} && git branch'`))));
  assert.deepEqual(allowed, []);
});
rpl392Check("a subshell, an array and a plain nested shell are no redefinition", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  for (const command of [`(cd ${dir} && git branch)`, `if (cd ${dir}); then git branch; fi`, `DIRS=(a b); cd ${dir} && git branch`, `bash -ec 'cd ${dir} && git branch'`]) assert.equal(denied(cloudPushIn(dir, command)), false, command);
});
rpl392Check("a push after a query is judged as before", () => {
  const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
  for (const command of [`cd ${dir} && git branch --show-current && git push origin feat/RPL-392-work`, `cd ${dir} && git fetch origin main && git -C ${dir} push origin feat/no-ticket`,
    "git -C \"$DIR\" branch --show-current; git -C \"$DIR\" push origin feat/RPL-392-work", "git -C \"$DIR\" remote -v; git push origin main", `cd ${dir} && git branch --list "$(git push origin main)"`]) {
    assert.equal(denied(cloudPushIn(dir, command)), true, command);
  }
  assert.equal(denied(cloudPushIn(dir, `cd ${dir} && git fetch origin main && git -C ${dir} push origin feat/RPL-392-work`)), false, "a literal keyed push stays allowed");
});
// RPL-392: a line the guard allows is judged once more as the words the shell passes. That step only refuses, in cloud and local sessions.
const inSession = (dir, command, cloud) => jiraPreToolUsePayload({ tool_name: "Bash", tool_input: { command }, cwd: dir }, { options: { cloud } });
for (const cloud of [true, false]) {
  const session = cloud ? "cloud" : "local";
  const sessionRepo = () => {
    const dir = newPushRepo("feat/RPL-392-work", { origin: RANIKUN_URL });
    mkdirSync(path.join(dir, path.dirname(OPT_IN_MARKER)), { recursive: true });
    writeFileSync(path.join(dir, OPT_IN_MARKER), "");
    return dir;
  };
  rpl392Check(`a line the second step cannot read is refused, ${session} (FAIL->PASS)`, () => {
    const dir = sessionRepo();
    assert.equal(denied(inSession(dir, "bash -c -- 'git push origin x; echo `'", cloud)), true); // not a runnable line
  });
  rpl392Check(`an existing refusal stays the same text, ${session}`, () => {
    const dir = sessionRepo();
    const plain = inSession(dir, "git push origin feat/no-ticket", cloud);
    assert.equal(denied(plain), true);
    assert.deepEqual(inSession(dir, "git push origin feat/no-ticket; true {a,b}", cloud), plain);
  });
  rpl392Check(`queries and unrelated lines stay allowed, ${session}`, () => {
    const dir = sessionRepo();
    const lines = ["git -C $D status", `git -C ${dir}/{a,b} status`, `D=${dir}; cd $D && git branch --show-current`, `bash -euo pipefail -c 'cd ${dir} && git rev-list HEAD'`, `bash -euo pipefail -c 'cd ${dir} && git log -1'`,
      "for f in {1..9999}; do git log -- $f; done", "for i in {1..900}; do gh api repos/a/b/pulls/$i; done", "echo {1..9999}", "coproc npm test", `git -C ${dir} push origin feat/RPL-392-work && echo {a,b}`];
    assert.deepEqual(lines.filter(command => inSession(dir, command, cloud) !== null), []);
  });
}
for (const dir of rpl392Dirs) rmSync(dir, { recursive: true, force: true });
if (rpl392Failures.length) {
  throw new Error(`RPL-392 scope cases:\n  ${rpl392Failures.join("\n  ")}`);
}
console.log(`passed: Jira tracking guard (${cases.length} PreToolUse cases, ${cloudCases.length} cloud-title cases, PostToolUse PR advisory, CLI hook path)`);
