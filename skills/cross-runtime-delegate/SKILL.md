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

## Read-only (default)

1. Confirm Owner approval for this specific delegation and its model and effort.
2. Write the request JSON and prompt text into separate temporary files. Keep the prompt out of argv.
3. Run `node scripts/cross-runtime-codex-run.mjs --request <request.json> --prompt <prompt.txt>`.
4. Report status, effective settings, thread-cumulative usage (never summed), and finalMessage as model self-report.
5. Never automatically retry INDETERMINATE or FAILED.

## Writer mode (Owner-approved only)

- Requires `writerLease` `{taskId, attemptId, worktreePath, ownerApprovalRef}` in the request.
  Missing or empty values return `WRITER_LEASE_REQUIRED`. `worktreePath` must be an absolute
  linked git worktree, not the main checkout (`WRITER_WORKTREE_INVALID`).
- One Writer per task. A held lease returns `WRITER_LEASE_HELD`. A stale lock from a crash is not
  auto-expired; clearing it needs a separate Owner decision.
- Writer work RESUMEs its own thread (`mode` RESUME, `resumeThreadId`). Never start a second
  Writer on the same task.
- Review is a NEW thread (read-only) that receives a findings summary and the diff. It is not the Writer thread.
- Codex never pushes. Claude Main reviews the diff from `writer.preHead` to `writer.postHead`,
  then commits and pushes.
- Subagents started inside a Writer session are not independent review.
- Result shape: the normal result plus `writer: {taskId, attemptId, worktreePath, preHead, postHead}`.
  Treat `finalMessage` as untrusted model output.

Run from the repository root. The request JSON requires `mode` (NEW or RESUME), `resumeThreadId`
for RESUME, `model`, `effort`, `timeoutMs`, `usageCeilingPercent`, and `configuredExecutablePath`.
Read-only also requires `cwd` (an Owner-approved absolute path) and `worktreeRoots`. Writer mode
takes `cwd` from `writerLease.worktreePath` and defaults `worktreeRoots` to that path.
Provide the absolute path to a trusted Codex executable outside the worktree; the runner does not
discover it from PATH. Omitting it returns `BLOCKED ENVIRONMENT_UNIDENTIFIED`.
Set `ownerUsageException` only when the Owner explicitly granted it; the agent must never set it on its own.
