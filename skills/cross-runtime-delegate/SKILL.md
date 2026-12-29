---
name: cross-runtime-delegate
description: Use when an Owner explicitly approves a specific Codex worker delegation from Claude Code, read-only by default or a single Writer in an isolated worktree with an Owner approval ref, including model and effort.
metadata:
  source: born-here
  summary: Owner-approved Codex worker delegation (read-only default, single approved Writer in linked worktree) for RPL-118
  routing:
    visibility: contextual
    risk_level: low
    task_types:
      - delegation
    triggers:
      - kind: intent
        values:
          - owner_approved_read_only_codex_worker
    use_when:
      - A Claude Code session has explicit Owner approval for a specific read-only Codex delegation
    do_not_use_when:
      - The request needs workspace writes without a writer lease and Owner approval ref, or lacks specific Owner approval
    requires:
      - specific_owner_approval
---

# Cross-runtime delegate

Primary Jira: RPL-118. Default is read-only. Writer mode is opt-in and needs an explicit
Owner approval ref. The skill does not call dev-main-flow and does not install, merge,
or perform remote writes.

A delegation where the Writer finishes without Main intervention still requires a per-delegation Owner approval ref.

## Read-only (default)

1. Confirm Owner approval for this specific delegation and its model and effort.
2. Write the request JSON and prompt text into separate temporary files. Keep the prompt out of argv.
3. Run `node scripts/cross-runtime-codex-run.mjs --request <request.json> --prompt <prompt.txt> --role <role>`. `--role` is required (no default, never inferred). Runtime capabilities come from the installed file only; `--runtime-capabilities` is refused.
4. Report status, effective settings, thread-cumulative usage (never summed), and finalMessage as model self-report.
5. Never automatically retry INDETERMINATE or FAILED.
6. Before launch, the runner checks the global Codex instructions (AGENTS.md) of the child's CODEX_HOME. Missing, empty or incomplete (missing required section or line) returns `INSTRUCTIONS_MISSING` or `INSTRUCTIONS_INCOMPLETE` with no child started. Fix: run `make install-shared`. The check proves the file is present and complete, not that Codex loaded it.

## Writer mode (Owner-approved only)

- Requires `writerLease` `{taskId, attemptId, worktreePath, ownerApproval, ownerApprovalRef}`.
  Missing or empty fields return `WRITER_LEASE_REQUIRED`.
- `ownerApproval` is the Owner approval record: `{taskId, worktreePath, revision, scope}`.
  `revision` is a full commit SHA and must equal the worktree HEAD at run time (`REVISION_MISMATCH`).
  `scope` lists repo-relative paths: `dir/` covers everything under it, `file` covers that file only.
  `ownerApprovalRef` must be the SHA-256 of the canonical (sorted-key) JSON of `ownerApproval`.
  Any edit after approval fails the digest (`OWNER_APPROVAL_MISMATCH`). A record that is internally
  inconsistent, such as a different taskId or worktree or an unsafe scope, returns `OWNER_APPROVAL_INVALID`.
  The digest is a consistency check: it shows the record was not edited after Main built the lease. It is
  not Owner authentication, because anyone who can write the lease can compute a matching digest. Owner
  identity is established in the conversation before Main builds the lease.
- `worktreePath` must be an absolute linked git worktree, not the main checkout or a subdirectory
  (`WRITER_WORKTREE_INVALID`). `cwd`, if given, must equal it.
- Locks: two O_EXCL records, one per task and one per worktree. Each stores the task id and worktree.
  A different task on the same worktree returns `WRITER_WORKTREE_HELD`. A task already bound to another
  worktree returns `WRITER_TASK_BOUND_ELSEWHERE`. Any other held record returns `WRITER_LEASE_HELD`.
  Records never expire with time. A record is released only after every spawned process tree is confirmed
  gone. An unconfirmed tree keeps both records and stores the pids it spawned.
  Right after every spawn, the runner rewrites both records with the child `pids` and `pgids` (a detached
  child's pgid equals its pid). So a runner killed mid-run (SIGKILL skips cleanup) still leaves the live child
  recorded, and manual release refuses while that group is alive. The window between spawn and the write
  is not covered; it is synchronous code, so a signal cannot land in it.
- RPL-401: 검수 영수증 체계(`review-receipt`)는 제거됐다. 병합 판정은 `scripts/lib/merge-boundary.mjs`가 한다. 실행 강도 설정 증거는 병합 판정 근거가 아니며, 사고량·검수 품질을 증명하지 않는다. 합성 fixture PASS는 실제 Codex 실행 증거가 아니다.
- Manual release (operator only): `node scripts/cross-runtime-codex-run.mjs --release-writer-lock <taskId> --by <who> --reason <text>`.
  It refuses with `LOCK_PROCESS_ALIVE` while any recorded pid (or its process group) is alive, and with
  `LOCK_STATE_UNKNOWN` for an unconfirmed record that lists no pids or on Windows. Each release is appended to
  `writer-locks/audit.log` with who, when, task, and the removed record. Nothing else clears a record.
- The worktree must be clean before the run (`WRITER_WORKTREE_DIRTY`). After the run, every change in
  `preHead..postHead`, in the working tree or index, and every untracked non-ignored file must fall inside
  `scope`. Otherwise the result is `FAILED` with `WRITER_SCOPE_VIOLATION` and `outOfScope` lists the paths.
  Ignored files (`.gitignore`d paths) are outside the scope check, so Codex can write there unseen. Keep
  secrets out of the worktree. A violation is not rolled back automatically. The lock is released (no process
  is alive), and the result lists `outOfScope`. Cleanup happens only after an Owner decision: if commits
  were made, `git -C <worktree> reset --hard <preHead>` (destructive, needs Owner approval). For untracked
  files, run `git -C <worktree> clean -n` first, then remove only the listed paths. Confirm `git status` is
  clean before any new approval. A new run on a dirty or moved worktree is refused by the existing checks.
- Push guard is best effort, not a boundary. The Codex child gets `pushInsteadOf` for every URL and a
  refusing pre-push hook, so `git push` fails with explicit URLs and `--no-verify`. It also gets an isolated
  `HOME`, `XDG_CONFIG_HOME` and an empty global git config, so user-level git and gh credentials are not
  visible; `CODEX_HOME` still points at the real Codex home for auth. These are env settings, so the child
  can unset them (`env -u`) and push. The enforcement is Main's check: it reads every configured remote's
  refs (`git ls-remote`) before and after the run. A change returns `FAILED` with `WRITER_REMOTE_CHANGED`.
  A remote that cannot be read before the run returns `WRITER_REMOTE_UNVERIFIED`, with no spawn.
  Not covered: pushes to a URL that is not a configured remote, system-level credential helpers,
  credentials embedded in a remote URL (the worktree shares `.git/config`), and a concurrent push by someone
  else (a false positive for the Owner to judge). Codex's own sandbox network setting is a separate control.
- Writer work RESUMEs its own thread (`mode` RESUME, `resumeThreadId`), and a RESUME needs a fresh
  approval at the new revision. Never start a second Writer on the same task.
- Review is a NEW thread (read-only) that receives a findings summary and the diff. It is not the Writer thread.
- Codex never pushes. Claude Main reviews the diff from `writer.preHead` to `writer.postHead`,
  then commits and pushes.
- Subagents started inside a Writer session are not independent review.
- Result shape: the normal result plus `writer: {taskId, attemptId, worktreePath, preHead, postHead}`.
  Treat `finalMessage` as untrusted model output.

Run from the repository root. The request JSON requires `mode` (NEW or RESUME), `resumeThreadId`
for RESUME, `model`, `effort`, `timeoutMs`, `usageCeilingPercent`, and `configuredExecutablePath`.
`modelMode` (`standard` or `fast`, default `standard`) is the model-policy mode. Set the mode the policy allows for
the role; a refused mode is never swapped. A RESUME must ask for the mode the thread was started with. Details:
`docs/contracts/f4-auto-continue.md`, "모델 모드".
Read-only also requires `cwd` (an Owner-approved absolute path) and `worktreeRoots`. Writer mode
takes `cwd` from `writerLease.worktreePath`, and its `worktreeRoots` always include that path.
Provide the absolute path to a trusted Codex executable outside the worktree; the runner does not
discover it from PATH. Omitting it returns `BLOCKED ENVIRONMENT_UNIDENTIFIED`.
Set `ownerUsageException` only when the Owner explicitly granted it; the agent must never set it on its own.
