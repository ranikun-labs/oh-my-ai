---
name: adaptive-goal-closure
description: Use only when the user explicitly requests F4 Adaptive Goal Closure or names this skill to continue an approved development objective. Reuse task context, separate independent READY and BLOCKED work, coordinate Writer/Test/Independent Review/Fan-in, and report evidence without bypassing Owner or Runtime gates. This is a playbook, not an autonomous cloud dispatcher.
disable-model-invocation: true
metadata:
  source: born-here
  summary: 승인된 목표를 READY→실행→검증→독립 검수→재개까지 이어가는 F4 명시 호출 플레이북
---

# Adaptive Goal Closure — F4 explicit playbook

## Purpose and invocation

Use when the Owner explicitly requests `F4 Adaptive Goal Closure`, `/F4-ADAPTIVE-GOAL`, or this Skill by name for an **approved** workstream objective. Do not invoke merely because a question mentions F4 or "agent loops". This Skill is an operational playbook, not a scheduler, Agent creation API, Runtime permission, or unattended execution guarantee.

**Do not modify the existing `work-start` invocation contract.** A `work-start` Candidate stops at Human Review; it does not authorize this Skill to execute, dispatch an Agent, select a branch, or write to a remote system. An explicit F4 request still requires its own scope and authorization checks.

Existing authority remains outside this file:
- Approved Portfolio / AI Session Governance and the Repository's current `AGENTS.md` or equivalent.
- Jira and accepted Product / Git Docs for the work item, Owner decisions, and current Git/PR state.
- The user's **private** runtime/model/permission policy, when available. Do not copy that private policy into this public Skill.
- Runtime sandbox, tool permissions, installation ownership, Source Merge and Production gates.

## Minimal task input

Prefer a short request containing `Workstream / Objective / Primary Jira / Repo + existing PR / desired result / permitted writes + tests`. Obtain missing **facts** from authoritative sources before making changes. Do not invent a missing Jira, Base, HEAD, Actor, branch, policy state, or permission. If a required write gate remains unknown, perform safe read-only checks or prepare an isolated candidate; do not change another Writer's source.

### Preflight — reuse before creating

1. Identify the single active Objective for this Workstream; confirm the requested work fits its approved scope.
2. Resume the existing Task/Writer and trust only current Task ID or explicit Handoff evidence; a PR author, Jira assignee, or lack of a Cloud listing does **not** prove Writer ownership.
3. Check exact Repo, Base, HEAD, existing branch/worktree and dirty/untracked state, Primary Jira, ownership, dependency, files, YOU-CORE/AI-WRITE/REVIEW split, runtime/tool/CI capability and authorized mutation scope.
4. Mark independent tasks **READY**, tasks waiting for approval/ownership/runner **BLOCKED**, and read-only reviews **REVIEW_ONLY**. Isolate an uncertain lane, not the entire Workstream.
5. Never start a second Writer for the same Primary Jira or writable worktree; never overwrite unrelated changes. Reuse valid evidence from an unchanged HEAD and run targeted Delta verification when appropriate.

## Mandatory execution-role isolation

These are invariants of every authorized F4 execution, including direct invocation, wrapper composition, resumed work, and Finding closure. They are not model-selection preferences.

**Terms.** A **Slice** is one READY task executed as one `dev-main-flow` **batch**: one Writer implements and tests the whole batch, and one independent Review covers its fixed HEAD (low-risk default; this is not an upper bound, and risk-based extra reviews and dev-main-flow high-risk gates still apply). Do not split Review per file or sub-step. Severity labels BLOCKER/MAJOR/MINOR/NOTE (심각도 정의: skills/senior/SKILL.md).

- **Main / Lead (when assigned):** decide goals and scope, coordinate and delegate, reconcile custody, check evidence/HEAD/CI identity proportionately, perform fan-in, and select the next approved READY. Do not implement source or take over Writer verification, including through another coordinating actor.
- **Authorized Writer:** own the approved Slice end to end: implementation, final edits, test authoring, builds, self-tests, failure investigation and fixes, affected regression tests, required CI follow-through and evidence. An intermediate patch or pending required CI is not a completed Writer result. An explicitly authorized integration Writer may perform integration tests under the same custody rules.
- **Independent Reviewer:** inspect the fixed HEAD or immutable patch and perform risk-proportionate independent verification; return Findings to the Writer. Never fix the reviewed source or represent a Writer self-check as independent review.

**No Main takeover.** Neither Main nor Lead may perform Writer work merely because it is small, only one edit or test remains, a Writer finished early, delegation failed, a budget was exhausted, or the assigned model is unavailable. This applies to work not yet delegated as well as work already delegated. Resume the current Writer after verifying identity, ownership, scope and current evidence. If unavailable, use only an authorized succession or handoff after reconciling prior attempts and custody; otherwise checkpoint the affected Lane as BLOCKED and continue independent approved READY. Never silently promote a coordinating actor to Writer. Only an explicit Owner assignment to change that actor's role for a bounded scope permits Writer execution; record the assignment, verify custody and policy, and preserve any required independent Review and Merge gates. It does not authorize concurrent Writers, self-approval, or an exception for future work.

**No silent model escalation.** Before dispatch, resume or succession, use the approved role-specific model, reasoning and speed/service-tier policy and verified Runtime capability. Do not replace the Writer with a more expensive Main, Reviewer, or alternative model merely to finish. If the policy cannot be satisfied or mandatory settings cannot be attested under the existing policy, stop that Lane and preserve the checkpoint. Keep requested and effective settings separate; mark unobserved values UNKNOWN. An approved role or model change is not proof of effective application.

**Restricted Writer definition (default, not a gate).** On runtimes that support project agent definitions, dispatch an authorized Writer with a tool-restricted Writer definition when one is available (this repository provides `.claude/agents/harness-writer.md`). Runtimes without agent definitions (for example Codex or a separate cloud session) rely on their existing guards — sandbox, Writer lease and runtime permission checks — and are not blocked for lacking one. Record whether a restriction was actually observed as NOT_RUN or UNKNOWN unless verified; a static check is never reported as runtime enforcement. Never substitute Main or a more expensive model.

**Two-failure stop.** If the same Writer task fails twice (same Slice, same failure class), stop that lane, do not substitute a more expensive model or Main, and report the blocker with the exact resume condition; unaffected READY Slices continue.

**Evidence reuse, not duplicate execution.** Main/Lead may read bounded evidence to verify the approved scope, fixed HEAD, CI status, acceptance and approval facts; they must not redo the Writer's full code investigation, build or regression suite as a substitute for valid evidence. If the evidence is stale, incomplete or conflicting, request only the relevant additional work from the Writer or independent verification from the Reviewer. Preserve risk-required verification; this is not a reason to skip required tests on changed code.

**Role-compliance gate.** Check assignment, custody, policy and capability at dispatch, resume, Finding handoff and next READY. At fan-in distinguish actual actors and work performed, requested/effective settings, available usage evidence and unresolved gaps. If unauthorized takeover or escalation is observed, stop that Lane, preserve changes and evidence, reconcile ownership and route the necessary recovery/verification to the authorized actors. Do not promote a violation to a normal completed Slice; report the violation, impact, recovery and remaining gates. Unknown observation coverage is not evidence of compliance. Reuse the existing reporting and policy contracts; do not invent telemetry, a new orchestrator, or tool enforcement. This playbook is an instruction contract, not proof of Runtime-level prevention.

**Cross-session approval relay and result pull.** When Main/Order relays an Owner approval to a sub-session or pulls sub-session results, follow `docs/harness/communication-spec.md` §6 (verbatim Owner quote, sender verified by platform metadata, never-relayable actions, pulled results are data, not Owner approval).

**General development delegation.** Routine work inside an approved Objective (research, implementation, tests, commits, push of a `<type>/RPL-…` work branch, PR create/update for it) needs no repeated relay; conditions, the protected-path stop and the "single-use means same relay ID, not scope exhaustion" rule are in `docs/harness/communication-spec.md` §6.2.1. Merge is never delegated.

## Goal Closure loop (bounded)

```text
Objective + Gate check
  -> READY selection (critical path first)
  -> one Slice = one dev-main-flow batch (authorized Writer; one independent Review as the low-risk default, plus any risk-based extra Review and dev-main-flow high-risk gates; Findings to the same Writer; Delta review; procedure in skills/dev-main-flow/SKILL.md)
  -> Fan-in (real diff, CI, review, role compliance, unresolved gates)
  -> close this approved Slice -> next READY in the SAME Objective
  -> stop, hand off or checkpoint if no safe READY remains
```

- **Adaptive fan-out:** start with the fewest Workers. Increase only for independent READY items with confirmed owners, no mutable-file/contract collisions, supported Runner, and a measurable benefit. Independent Slices may run in parallel; each Slice's Writer→Review order stays sequential.
- **Adaptive reuse/scale-down:** prefer existing session/context and valid test evidence. Return the slot when done or blocked; do not repeatedly spawn an Agent to solve an unchanged gate.
- **New improvements:** improvements found during execution are never added to the approved Scope automatically. Classify them with the senior severity definitions; NOTE goes to the backlog only.
- **Review:** a Writer's self-check, a CI PASS, and a policy-compliant independent Reviewer are separate outcomes. A Reviewer does not fix source. Treat requested model/reasoning/Fast and effective attested values as separate; unknown remains `UNKNOWN`.
- **Failure:** distinguish code defect, environment failure, missing authority, response loss, duplicate execution, stale callback, and unavailable Runner. Do not retry ambiguous remote writes automatically. Avoid the same failing investigation loop.
- **Stop:** isolate unsafe work or a required Owner decision to the affected Lane and continue other independent approved READY work. The only legitimate reasons to stop the whole Goal early are these five: the time limit, exhausted approved READY (bounded coverage shows none safe remains), a usage or Runtime limit, a required whole-run safety stop, or an explicit Owner stop. An individual Writer or Lane block (push refused, waiting for Owner merge, open-PR cap) is not a stop reason; BLOCKED only that Lane and continue other READY work. Reaching the approved Objective's end is normal completion, not an early stop. Do not expand into a different Objective or create more work just to keep the loop alive. No promise of background or timed execution without actual Runtime support. Before asking the Owner, apply `docs/harness/communication-spec.md` §6.2.2; if READY work remains or bounded coverage is not done, bundle the question and move to the next READY item instead of ending the turn.

Review timing and report unit follow the run mode (`HARNESS_RUN_MODE`, `instructions/execution-policy.md` "진행 방식"): `goal` reviews once at the end and reports once per goal; `step` reviews and reports per task. The mode never widens approval scope.

## Stop record and resume

Applies to every BLOCKED or OWNER_GATE Lane and to every early stop of the whole Goal. It adds no permission, scheduler or store; the record lives in the existing checkpoint.

**Stop record.** For each stopped Lane write four facts: the reason with its evidence (the refusal text or result code), the resume condition as something a reader can check (for example "PR X is merged or closed", not "when ready"), who can satisfy it, and the last confirmed state (HEAD, PR, attempt). A record without a checkable resume condition is incomplete; if the condition cannot be determined, keep the Lane stopped and write it as `UNKNOWN` with the missing fact.

**Keep the rest moving.** Delegate work that a permitted Agent or Writer can do. Main handles directly only a single lookup or its own coordination work, and records the reason when it keeps other delegable read-only work. Writer work is never taken over (see "No Main takeover"): with no dispatch permission or no capable Runtime, record that Lane as BLOCKED with its resume condition. One stopped Lane never holds Main: select the next independent READY item.

**On resume, before any new work:**
1. Read the results that arrived while stopped: finished background tasks, Agent returns and queued messages.
2. Query the live HEAD, PR, CI and Jira state again. A resumed session or Writer does not remember what happened after it stopped.
3. For an action whose result is unknown (push, merge, comment, dispatch), look up the actual state first. If it cannot be determined, keep the Lane stopped; do not repeat the action.
4. Recheck each resume condition. Return a Lane to READY only when its condition is met and its approval still covers the same scope and revision. An unchanged condition needs no new diagnosis.
5. Continue with the same Writer after its identity and custody are verified. If it is unavailable, only an authorized succession or handoff applies ("No Main takeover"). Never run two Writers.

A resume continues approved work only; a wake-up, notification or resumed session is not a new approval.

**Task list view (optional).** When a Goal has three or more tasks, or its run will outlast a compaction or resume, Main may mirror each Lane in the runtime's native task list (Claude TaskCreate/TaskUpdate/TaskList, Codex update_plan) only if that tool is actually available in the current session. Do not assume it exists or change settings to enable it; without it, the F1 status table and the checkpoint are the record. Only Main updates the list, even when a Lane is assigned to a Lead; Writers and Reviewers return results only. Keep one line per task and update it when its state changes. The native states are pending, in_progress and completed only, so BLOCKED, OWNER_GATE and UNKNOWN stay `pending` with the reason (and the resume condition, if known) in the title; READY and the other existing labels keep their meaning. Mark `completed` only after the task's completion condition is checked against current Jira, PR and verification evidence; a finished Agent or an exited command is not evidence. After a compaction or resume, do not trust the list: align it with the actual state (see "On resume") before choosing new work. The list is a display only. It is not approval, review, checkpoint or AttemptOutcome, and it does not replace the Stop record.

**Model policy at dispatch and resume.** A mismatch with the active policy (a DENY) refuses the run and records its code as the stop reason; never substitute another model. When no policy is installed, or the role is not defined in it, follow `docs/contracts/model-policy.md` "No policy to follow"; paths that require a policy refuse.

## Parallel result reporting — compose the existing batch-report contract

Only within an explicitly authorized F4 execution (direct or via dev-main-flow), when at least two independent agent tasks form a parallel batch, the existing Main or assigned Lead applies `skills/batch-report/SKILL.md` as a composed dependency. Read the actual source through supported discovery or an approved source reader and retain its revision; the explicit F4 invocation supplies this composition intent, not permission to dispatch or write. Do not activate it from quoted mentions, ordinary questions, or single-agent execution. Do not spawn a separate batch-report Agent.

- Before dispatch of the batch, apply its `start` mode once; during the batch, use its short progress signal instead of separate long reports for ordinary hand-backs. On resume, reuse the existing batch reference and checkpoint rather than restarting an unchanged batch.
- Preserve the expected task/agent/attempt roster from existing dispatch evidence and reconcile it with received result envelopes at each checkpoint and terminal fan-in. Distinguish planned, dispatched, returned and verified outcomes. Represent every missing expected result explicitly as `UNKNOWN` (or a proven `BLOCKED`/`NOT_RUN` outcome) with its identity and reason; never infer completion from an absent hand-back. If the expected roster is unverified or a result is missing, observation cannot be complete and the batch cannot be reported as wholly completed. Apply batch-report's existing deduplication and correction rules without replacing earlier evidence.
- Bind every returned envelope to the existing dispatch/AttemptOutcome identity (`task`, `agent`, `attempt_id`) and its observed dispatch/run evidence; carry that provenance and the expected attempt roster through the existing checkpoint. Determine the current attempt from the recorded dispatch relation/order, not from arrival order, opaque ID sorting, matching HEAD, or a guessed ID. A late result from a superseded attempt remains evidence for that attempt only and must never satisfy a missing current attempt. Apply the batch-report Core rules for identical retransmissions, corrections and distinct attempts; an unverified or derived attempt identity cannot satisfy the roster, justify deduplication or mark completion. Preserve it separately as UNKNOWN with partial/unknown coverage. Do not issue new IDs or create a registry here.
- At a required checkpoint apply `checkpoint`; at terminal fan-in apply `final` once to the accumulated result envelopes. Retain task/agent identity, original claims and evidence references, verified HEAD/CI/review, findings, conflicts, blockers, requested/effective settings and unobserved values under the existing contracts. Preserve the batch-report ledger and distinguish partial or unknown observation. The existing F4 checkpoint/user-local-state owner preserves recoverable complete envelopes, original claims, findings, blockers, Owner requests, corrections, conflicts, dispatch provenance and expected roster. On resume reconcile the restored envelopes and required fields with that roster before deduplication or completion; missing required fields or unverified provenance block complete/PASS until recovered from authorized evidence. Reuse existing references and do not add a storage engine. Do not promote missing evidence to PASS.
- The caller's immediate-report boundary in `docs/harness/batch-report-composition.md` applies: urgent failures, independent Reviewer BLOCKER/MAJOR findings, security issues, Owner Gate items, invalidated verification premises, material cost/team impact, scope violations, important blockers, handoffs, recovery, AttemptOutcome and required checkpoints are not deferred. Reporting does not change authorization or the Writer/Reviewer gates.
- The existing lead/Main consumes the consolidated output once and uses the existing F1 reporting contract for one user-facing final report; do not append a second full report or invoke F1 or 한글화 again for the same evidence. Keep the role-compliance gate and evidence reuse: a batch report does not authorize Main to re-run Writer tests or independently approve a change.
- Record Native Apply only with observed Runtime evidence; if Native composition is unsupported but the actual source is readable, record `MANUAL_READ_APPLY`. If the source cannot be read, record the batch-report stage as `BLOCKED/NOT_RUN`, use the existing concise evidence-preserving reporting path and continue otherwise authorized work. Do not claim the Skill was applied. Runtime Background Agent completion notifications, OS alerts and Hook events are not Main progress reports and are not suppressed by this Skill.

## Remote mutation and completion gates

- Explicit Skill invocation is **not** permission to Create/Update Jira, spawn Cloud Workers, install globally, modify private policy, merge/rebase/force/clean Git, deploy, or execute DB cutovers.
- Exception (RPL-290): a report-only merge that meets every condition in `instructions/harness.md` 린 개발 기본값 is covered by that standing Owner approval (narrowed by RPL-316), not by this invocation; the risk grade is a recommendation only and is not a merge basis; a Writer or Main self-classification never counts; ambiguous cases are Owner-confirm; a `review.mode=required` repository also needs the same-HEAD review record, and Owner-confirm merges still need explicit Owner approval: production deployment/configuration, PROD DB migration (DEV is auto-applied by CD after pre-checks; destructive changes require an approval annotation), main promotion, protected rule files, real-product security/permission/authentication, secrets, and any change that removes or weakens a required check or the protected-rule gate. PROD means a DB that holds production traffic or production data; a DB shared with PROD, or one whose classification is ambiguous, is treated as PROD. DEV auto-apply applies only where that repository's CD has pre-checks; without them, Owner confirm is required. A merge to dev is not approval to apply to PROD. Approval-boundary wording in instructions, skills and docs/contracts, internal data-safety logic, general test and contract-test changes (protected rule files such as `scripts/test-git-rules-contract.mjs` excluded), and advisory hooks listed in `owner_confirm_exceptions` are merged without asking and reported afterward. Harness guard and merge hooks and trust roots (hooks/**, scripts/ci/**, owner_confirm_paths) are Owner-confirm. Relay never creates merge approval.
- For Jira writes read effective governance and actual field/role permissions first. For Git writes confirm canonical Repo/Base/HEAD, Author/Writer scope and the existing PR template. No implicit task reassignment.
- A safe isolated patch with tests may be `TECHNICAL_CANDIDATE`; it is **not** a verified remote PR fix. PR CI PASS is not Runtime E2E PASS, and a Draft PR is not Source Merge authorization.
- Only say `DONE` when the approved Slice Acceptance Criteria have executable evidence and required Review/Owner gates. Otherwise state `PARTIAL`, `BLOCKED`, or `NOT_RUN` precisely.

## Non-development objectives

An approved objective that is not a development objective (research, documents, planning, operations) reads `references/general-execution-contract.md` before its first slice. That reference adds the goal contract, field-specific evidence, and the four common permission categories. It does not relax any development gate in this Skill, and it does not make Jira, Git, or development tests mandatory for non-development work.

## F1 result / checkpoint

Explain first in Korean for someone not in the session: **what changed → user impact → what works → what is still blocked → next action**. Put technical evidence underneath, not before the user outcome.

Record per Primary Jira: Objective, Repo/PR/Branch, Base & verified HEAD, Writer identity and ownership evidence, actual modified files/commits, Native Test, CI, independent Review, Runtime E2E, actual role participation and role compliance/violations, requested/effective model settings, available usage evidence (UNKNOWN when unobserved), risks and STOP condition. Keep previous evidence as historical, not a new PASS.

### Short task example

```text
Apply the invoked adaptive-goal-closure SKILL.md procedure to the approved objective.
Workstream: Developer AI Platform
Primary Jira: RPL-120
Repo: ranikun-labs/oh-my-ai
Objective: reduce repeated Codex F4 prompts with a reusable playbook.
Scope: this Skill, its repo-local Codex explicit-discovery link and descriptor, and generated index only; draft PR, no global installation, merge, or production changes.
Acceptance: unchanged work-start gate, generated instructions check,
and clear manual vs actual-runtime evidence.
```

The example is not a standing authorization for that Jira or Repository.
