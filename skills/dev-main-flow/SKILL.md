---
name: dev-main-flow
description: Use only for development start or resume requests (implementing, modifying, or opening or continuing a PR for an approved Objective). Not for questions, explanations, review-only requests, status checks, docs Q&A, quoted mentions of this Skill, or implementation requests without an approved Objective; those stay read-only. Loading it is not approval to start a long run. Implicit (AI-proposed) invocation is propose-only, asking the Owner first; a long run starts on explicit invocation or on an Owner request for an already-approved Objective. A bare $dev-main-flow resumes the existing approved Checkpoint.
metadata:
  source: born-here
  summary: 기존 개발 기능·승인·실행·범용 인계·서비스별 보고를 연결하는 임시 진입 안내
---

# Dev Main Flow — temporary composition entry

## Ownership and invocation

Primary Jira: RPL-113, for Intent/Skill entry only. RPL-120 owns F4, RPL-119 owns F1,
and RPL-93/94/115 plus existing Handoff owners retain their contracts.
RPL-113 and RPL-120 are separate work items under the existing Workstream objective.
These Jira references identify the owners of this Skill's Source contracts; they do not replace the caller's actual Workstream, Objective, or Primary Jira.
This file grants no new Writer assignment, branch custody, global installation, private-policy or private-data access, merge, deployment, or remote-write authority.

Every direct bare `$dev-main-flow` invocation, clear work-with-this-Skill request, or other explicit Skill workflow must end with a function-first Korean F1 section, including status/design-only, full continuation, execution, BLOCKED/no-READY, and budget-stop outcomes. Do not wait for `/F1` or another prompt. This output requirement grants no new authority.

When this Skill is actually discovered/loaded or read through an approved source path, a direct bare `$dev-main-flow` invocation or a clear direct request such as “Let’s work on our current Workstream with this Skill” means resume the caller's existing approved Objective and Checkpoint, apply this workflow, and invoke the existing F4 playbook after its gates. No second long prompt or separate `$adaptive-goal-closure` invocation is needed.

```text
$dev-main-flow
```

The continuation request does not create or infer a new Goal, Objective, Acceptance Criteria, or Primary; authorize Jira fields or Git writes; assign or replace a Writer; grant Runtime, merge, install, or private-data capabilities; or satisfy the Objective/Scope/Acceptance Criteria/ownership gates below. If the existing Objective, approval, or custody is missing or ambiguous, block only the affected scope, identify the precise Owner input needed, and continue independent safe READY work. A direct request limited to status, design, explanation, or a next-goal recommendation remains read-only even when it names this Skill. A quoted or discussed invocation and ordinary conversation do not activate the full workflow; ordinary conversation may use only existing read-only planning when an approved Runtime instruction already references this Skill. This body cannot load or register itself: in an unregistered environment, the bare call has no proven effect until a supported loader or source reader actually provides this Skill.

## Run mode (RPL-349)

Read the run mode (`HARNESS_RUN_MODE` = `step` | `goal`, default `goal`; order and rules in `instructions/execution-policy.md` "진행 방식") and follow the matching flow. `/dev-main-flow goal|step` (`$dev-main-flow goal|step` in Codex) overrides it for that run only. This Skill stays the single entry. In `goal`, when several approved items run in a row, use the F4 procedure in `skills/adaptive-goal-closure/SKILL.md` as the engine: implement everything first, one independent review at the end over all PRs and fixed HEADs, one report per goal. `step` keeps per-task review and report. Run mode never widens approval scope, never relaxes the fixed Owner-confirmation list, and an unknown value means `step`. `goal` continues only within an Owner-approved Objective, whether invoked explicitly or by a natural-language request (Owner decision 2026-12-08, RPL-349); with no approved Objective or an ambiguous scope, ask instead of running. A self-suggested invocation stays suggest-only.

## Full-wrapper workflow

Apply this ordered workflow only for the direct bare invocation or clear continuation request defined above; status/design/explanation-only requests and quoted mentions remain read-only. Use the Owner's explicit run budget when supplied and 60 minutes by default. Record the selected budget, the actual UTC start and the calculated UTC deadline. Use the time for safe approved work and checkpoint at the deadline unless an earlier stop condition in section 5 applies. Never imply background execution, an automatic restart, or control over another Cloud session.

### 0. Prompt Preflight and approval gate

- Run Prompt Preflight once before any write or delegation: check the premise, duplicate work, and safety conditions of the request.
- If the Objective, scope, or permissions are not already stated in the current order or the existing approved Checkpoint, ask once: "이대로 진행할까요?" and wait for the answer. Do not infer approval from loading this Skill, from the Skill's own description, or from an earlier summary.
- Loading this Skill is not approval to start a long continuous run. Continuous execution stays under explicit `adaptive-goal-closure` (F4) invocation.

### 1. Resume the real workstream and establish current truth

Identify the existing Workstream, active Objective, Primary Jira, repository, PR, verified Base/HEAD, branch/worktree custody, checkpoint/context, prior decisions, dependencies, and actual Writer/Task. Use supported connected sources or the approved source reader; do not infer identity, ownership, or approval from a directory name, assignee, PR author, copied text, or missing search result. Read only relevant context and never inspect raw transcripts.

Follow the current explicit Owner instruction for this request and its authorized scope; an older summary or Skill recommendation cannot override it. Keep authority tied to the fact being checked: accepted decisions and canonical accepted Git documents govern product/architecture contracts; Jira is the live record for issue status, recorded Acceptance Criteria, dependencies, and next actions; actual repository HEAD/diff, tests/CI, and independent review establish implementation reality. Confluence is a human-readable projection and context source; verify the accepted Git source where available, and do not promote a projection or handoff candidate into a new approval. If sources conflict, preserve the conflict and request only the decision needed instead of silently replacing an accepted contract. For each source, retain its URI/path, revision or observed timestamp, and the time it was read. Prefer live retrieval during this run. Reuse older evidence only when its referenced revision/HEAD is unchanged and the evidence is still valid; otherwise refresh it or mark it stale/unknown. Do not claim “latest” without current retrieval evidence.

Compare Confluence and Git documentation, Jira facts/acceptance criteria/dependencies/next actions, and the actual PR/HEAD/checkpoint. Report contradictions as `CONFLICTED` and collect only the decision needed to resolve them. If a connector, document, checkpoint, or current runtime source is unavailable, name that gap and its effect; keep independent safe work moving.

At the start of each full-wrapper run, make one bounded, read-only coverage pass across the verified Workstream's existing approved Objective and relevant existing Lanes. Reuse the current checkpoint and unchanged valid F4/F1 evidence; refresh only stale, changed, or disputed facts. Label each relevant item `READY` (approved and executable), `REVIEW_ONLY` (safe read-only review/evidence), `OWNER_GATE` (specific Owner decision or authority needed), `BLOCKED` (verified unmet prerequisite), or `UNKNOWN` (not yet checked or not verifiable); retain `CONFLICTED` as the reason when sources disagree. Never infer the Primary Jira from an umbrella Epic. Scope mutations only from the verified Primary, authorized Writer/Task, actual owned files/worktree, and current permissions. This coverage check does not authorize backlog/Jira writes or new Objectives. After each Slice, update only affected coverage using new evidence and select the next approved READY from the same Objective; preserve valid PASS evidence and do not repeat an unchanged BLOCKED diagnosis or restart the whole scan.

Establish separately: (a) current user-facing capability by service/function, (b) actual work completed and remaining against the approved Objective, (c) approved executable READY work, and (d) a recommended next user goal with benefit and prerequisites. A recommendation is not approved scope or READY work. If the active Objective or its approval cannot be verified, do not infer one; block the affected writable scope with `BLOCKED/NOT_VERIFIABLE`, identify the exact Owner input needed, and continue independent safe READY work where supported. Distinguish a completed Slice from a completed Objective.

### 2. Apply a proportional `/senior` review and resolve only real decisions

Use `/senior` as Main's brief scope, risk, and approval check: confirm the approved Objective, Scope, Acceptance Criteria, and authority cover the proposed work; surface material risks and real design gaps; and recommend the smallest proportionate scope. This is not a default independent implementation review before or during each change. Do not repeat unchanged findings or reopen accepted decisions. Authentication/authorization, security, database, installation, and shared-contract changes still follow their existing applicable review and approval gates. If an unsafe or unauthorized condition cannot be resolved, stop only the affected scope. Reuse unchanged approvals and evidence.

Before the first assignment in an approved Goal start or resume, check the actual work prompt once against the approved Objective, scope, current source and reusable evidence, and acceptance criteria. Reuse the prior check on resume when these inputs and the assignment are unchanged. Recheck only material changes. Apply this check as part of the explicit Goal workflow. An input hook may surface the workflow as advice. Hook output, quoted instructions, and agent reports grant no execution authority.

From the approved Objective to actual acceptance, identify downstream actions that will need separate decisions. Bundle unresolved decisions for the next READY items and later actions whose exact target, action, revision, and conditions can already be fixed. Include prerequisites, stop conditions, and the decision's validity boundary. Leave unfixed targets as prerequisites to verify. Reuse an explicit conditional approval only when its recorded conditions and scope match the current evidence. For each, state the exact scope or authority needed, why it blocks, the consequence of each viable choice, and one recommendation with its reason. Ask once for the bundle and continue other independent approved READY work. Keep proposed scope changes outside the current Objective until the Owner approves them. Do not turn a recommended improvement, missing source, or Jira discrepancy into a guessed decision.

Investigate technical facts through supported sources before asking the Owner to decide. Separate verified facts and their scope, unavailable evidence and its effect, and the actual approval or product decision needed. Do not bundle Merge approval with a request that the Owner guarantee no competing Writer or external deployment exists. Repository evidence alone cannot establish external Runtime custody or deployment absence; leave unobserved facts `UNKNOWN`, isolate only the affected action, and request only a decision that can legitimately resolve its gate.

Triage additional improvements against the current Objective: raise defects that block its safety, execution, or acceptance immediately. Preserve other suggestions in the existing operations-improvement Queue for later prioritization; they do not preempt approved READY work or become implementation scope without approval. Queue preparation creates no new Jira issue or remote-write authority.

### 3. Maintain existing Jira records only within explicit field scope

Read existing Jira facts and reconcile progress, Acceptance Criteria, dependencies, and next actions against current evidence. Update an existing issue only when the authorization identifies the target issue and fields, or an exact previously approved reusable scope covers those fields, and the connected Jira role/field policy permits the update. Otherwise provide the proposed field delta without writing it. Jira progress metadata is not implementation evidence.

Where update authority exists, batch ordinary PR-body, Jira, and F1 summary updates once at F4 fan-in, after implementation, test/CI, and review facts settle. Keep execution-state, important-blocker, AttemptOutcome, and required checkpoint updates current when needed; batching summaries must not defer them.

Do not create an issue by default, transition an issue to Done without proven acceptance, change assignee or ownership, or update unspecified fields. Treat any role/ownership metadata separately from implementation and require its own explicit authority. A missing Jira connector or policy check blocks only that Jira mutation; it does not block independent read-only review or approved repository work.

For an existing Jira or Confluence record proposal or authorized update, compose [work-record-sync](../work-record-sync/SKILL.md) for its target, approval, concurrency, write, and readback gates. The reference grants no mutation authority and does not permit record creation.

#### Jira closure comment draft (existing Primary only)

At a meaningful state change of an approved development session, prepare a concise Jira comment draft from the existing F1, handoff-prompt, and verified checkpoint evidence. Keep implementation, review, merge, Runtime apply, deployment and acceptance distinct. Do not invent a new Jira status or field.

| Situation | When to prepare the draft | Content to record |
| --- | --- | --- |
| STOPPED / HANDOFF | Actual interruption or handoff, including a material blocker | Completed scope and user effect; current PR/HEAD; verified tests and NOT_RUN; blocker, remaining work, responsible role, and exact resume condition. |
| REVIEW_PENDING | Implementation and required pre-review verification finished; independent review is next | User effect and actual changed scope; PR/fixed HEAD; test/CI evidence; review scope, remaining gates and next action. |
| DELTA_REVIEW_PENDING | Required findings corrected and affected verification finished; independent delta review is next | Findings and actual corrections; reviewed old HEAD and new HEAD; affected tests/CI; delta review scope and remaining gates. |
| COMPLETED | Original Acceptance Criteria and required acceptance proven, including verified target branch and merge SHA when merged Source is required | User effect; PR and actual Merge SHA when applicable; verification and independent review; acceptance and Runtime/apply/deployment states; remaining separately owned work or none. |

The four situation labels describe drafts only; they are not Jira workflow states. Ordinary PR-body, Jira, and F1 summary updates are batched at F4 fan-in; parallel-agent progress follows the F4 batch-report composition in `skills/adaptive-goal-closure/SKILL.md`; important blockers, security issues, Owner Gate items, handoffs, recovery, AttemptOutcome and required checkpoints are not deferred. Reuse the latest evidence and do not repeat the same state and evidence. If the review or required CI is still pending, report that actual state; never turn an implementation or CI PASS into acceptance. Preserve an original acceptance condition for an unmerged candidate without forcing a merge.

A comment draft is not publication, a Jira transition, or write approval. Read the live existing Primary and relevant existing comments before proposing publication; if unavailable, keep an explicitly unverified draft. Use [work-record-sync](../work-record-sync/SKILL.md) for the exact target, action (append comment), content approval, live permissions, concurrency and scoped readback. Reconfirm the source HEAD/evidence and current record immediately before any approved write. Do not post a duplicate, replace existing comments, or retry an ambiguous write; retain the exact proposed text and report the resulting state as unknown if readback cannot establish it. A read-only/status-only call may inspect and propose a draft, but must not publish it. A Hook or SessionEnd event grants no write authority.

Done is a separate approved transition under section 5 and the owning workflow, never a side effect of a comment. Do not mark a ticket Done without its original acceptance evidence, required gates and exact transition authority. Record only the approved delta, and verify the stored comment or transition separately. No new Skill, record engine, ledger, or automatic Jira write is introduced.

### 4. Enter the existing F4 playbook without weakening its gates

The full-wrapper request above is the explicit request to apply the existing adaptive-goal-closure playbook, so no second prompt is needed. Read the actual dependency through supported Skill discovery/catalog or an approved source reader; retain its source URI and revision and follow its current contract. If Native Skill discovery or Apply is unavailable but the approved source is readable and the existing authority permits manual use, label that evidence `MANUAL_READ_APPLY`; never report it as Native. Do not treat the copy in this Skill or a manually remembered procedure as proof that the dependency was loaded. If the source or required authority cannot be verified, mark only the F4 execution stage `BLOCKED/NOT_RUN`, report the actual limit and safe alternatives, and continue independent read-only review or other approved READY work.

Before any writable F4 lane, verify the existing approved Objective, exact Scope, Acceptance Criteria, permitted actions, repository/Base/HEAD, current Task and Writer custody, runtime/tool/CI capability, and required Git/Jira evidence. `git-work-preflight` is consumer-only: it may be requested only by an explicitly invoked `work-start`, `jira-work`, or `manual-review` consumer. This wrapper does not invoke those consumers or the preflight implicitly. If that evidence is required but unavailable, block only the affected lane and continue independent approved READY work. The wrapper invocation supplies explicit F4 intent but none of those facts or permissions. If the original Writer identity or worktree custody is unknown, block writes to that original task, branch or worktree; assess an isolated local candidate under the approval conditions below. Do not start a duplicate Writer, take over another Writer's branch, create Writer succession, or dispatch a Worker without supported Runtime capability and explicit ownership/dispatch authority.

Make one bounded custody check using the relevant Jira, PR and accessible execution records, then retain the result. Unknown custody of the original task or worktree still protects that scope. If the current authorized Writer is verified to be the same Writer and the existing approval demonstrably covers a fresh isolated worktree for the same approved Objective, Scope and Acceptance Criteria, that Writer may continue there from the verified canonical Source revision within the approved Source scope without asking for the same approval again. Inaccessible historical artifacts alone do not invalidate that verified authority. If the original or candidate Writer authority is unknown, or the existing approval does not demonstrably cover the isolated work, a separate current approval for an isolated local candidate and tests remains necessary. Before proceeding, verify the current candidate Writer and isolated work area as well as the approved Objective, Scope, Acceptance Criteria and canonical Source revision within the approved Source scope. Resolve these technical facts through supported sources rather than asking the Owner to repeat a valid approval. Continue that candidate without repeating unchanged custody searches or approval questions. Preserve the original branch and unreflected changes, claim neither termination nor succession, and confine unresolved conflicts to affected files and later integration. This exception grants no remote write, dispatch, Merge, install or deployment authority and does not infer the default branch to be the approved Source.

For a small approved low-risk scope, the authorized Writer completes the whole approved batch and its related tests/required CI before one independent review of a fixed HEAD. Do not request review per word, file, or draft, or spawn High by default. Group findings for the same Writer; after a fix, rerun affected tests and review only the delta, including CI newly required by the new HEAD, before fan-in and the next independent approved READY. For an approved isolated Draft mutation, do not add a prepublication independent review followed by a repeated postpublication Source review: the final Reviewer checks the exact published HEAD and CI once, or the immutable patch if remote publication is not authorized. Main's postpublication blob/HEAD/CI identity checks are not another full review; a Source/HEAD diff invalidates the pass and requires the appropriate delta review. Keep Writer, Test/CI, Reviewer, and Owner decisions distinct; retain existing Writer ownership, F4 next-READY, Independent Merge, and Production Guard gates. Use only safe bounded parallelism and evidence reuse; do not repeat an unchanged blocked diagnosis or duplicate the F4 engine contract.

Build every internal (Claude subagent) independent review request only through the `skills/agent-review` Main procedure and `skills/agent-review/references/review-prompt-template.md`; Writer id and Reviewer id are required in that prompt. The template's read-only rule forbids source, policy, and Jira edits only; it does not forbid recording the review receipt.

Codex and external reviews are outside that Claude-subagent procedure. Codex review records must follow the `--codex-runner-result` requirement in `skills/agent-review/SKILL.md` section 8; external reviews follow `skills/agent-review/SKILL.md` section 8b. Codex and external review requests also include the Writer id and the full fixed HEAD SHA. The Reviewer id source differs by path:
- Codex: Main chooses the Reviewer id and passes the same value as `reviewBinding.reviewerId` in the runner request and as `--reviewer-id` to `record`. `record` stores a Codex receipt even without `--codex-runner-result` (a missing binding is recorded as UNKNOWN effort), but it rejects a binding whose value mismatches or is malformed (`scripts/review-receipt.mjs` Codex branch, lines 143-148). The merge gate accepts a Codex receipt only when its runner binding matches repo, PR, HEAD, and reviewer id and the run succeeded (`scripts/lib/review-receipt.mjs` `codexRunBindingProblem`, lines 773-778, called at 1675-1677). No bind step applies. The nonce format is checked by `agentBindingProblem` (`scripts/lib/review-receipt-agent-binding.mjs`, line 326), which runs only for Claude receipts, so for Codex the `nonce` command is recommended but not enforced.
- External: there is no Reviewer id. Pass `--external-reviewer <label>` instead; `--reviewer-id` is rejected (`scripts/review-receipt.mjs` external branch; `skills/agent-review/SKILL.md` section 8b).
Do not apply the Claude nonce/bind steps of `skills/agent-review` to either path.

A Slice in `adaptive-goal-closure` is one READY task run as one batch. Each batch's Writer return must state: fixed HEAD (full SHA) or immutable patch; changed files; test and CI commands run with results (CI run link or ID); impact check; root causes fixed; NOT_RUN items with reason. Writer self-verification and CI PASS are separate from the independent Review and do not replace it.

Main coordinates ordinary conversation, goal selection, and existing Owner approval decisions. For approved development execution, the default operating preference is Main → internal order/execution Subagent (lead) → current authorized Writer (approved batch implementation, self-tests, and required CI) → separate independent Reviewer → lead → Main. Within the existing F4 playbook and approved scope, the lead coordinates task breakdown, work instructions, verification plans, ordering, repeated-finding handoff, and next READY; in-scope execution choices do not require a new Main approval each time. Product-contract changes, additional authority, and unresolved risks return to Main in the existing decision bundle. At whole approval-bundle closure, the Reviewer checks the original approved Objective, Scope, and Acceptance Criteria, the authorized order, and the actual fixed HEAD plus test/CI evidence, rather than relying only on the lead summary. Findings return to the same Writer for affected tests and delta review; Main does not add a full code review by default. Prefer the restricted Writer definition described in `adaptive-goal-closure` (Mandatory execution-role isolation); its absence does not block dispatch.

lead 런타임(Claude Subagent 또는 Codex)은 dispatch 권한과 Runtime capability를 통과한 쪽으로 정한다. Codex lead 실행 경로는 확인 전까지 UNKNOWN이다.

Before coordinating execution, the lead accepts the exact Objective, Scope, Acceptance Criteria revision, current Writer/Task custody, Reviewer role, allowed verification, and return conditions. The lead owns the bounded execution loop and returns its observed participant IDs, participation and spawn/resume/continue events, and observation coverage with the final evidence. Main owns final user-facing F1 and marks any missing participant coverage `UNKNOWN`; roles are not Agent counts.

Reuse an existing lead session when valid. Creating or resuming a lead requires existing dispatch authority, supported Runtime capability, and verified current Writer/task custody. If any is unclear, do not claim Native success, override custody, or start or claim Writer succession. If unsupported, mark only the affected stage `BLOCKED/NOT_RUN` and use permitted manual alternatives. The lead creates no new coordinator, Cloud Task, controller, engine, or authority. Do not change model settings or copy private model policy into routing based on a coordination choice. Coordination does not alter risk gates; even a single-file security change follows its existing gates. Main handles product decisions, Owner decisions, final F1, and verification of the existing separately authorized Merge gate; it does not take over Writer or Reviewer duties.

For an authorized parallel agent batch, the F4 playbook owns the `batch-report` composition (start, checkpoint and final); use that one aggregate as the input to this fan-in, not an additional report or Agent. At fan-in, the lead gives Main only a concise outcome and changed facts, exact HEAD, test/CI/review references, failures and unresolved findings, risks, needed Owner decisions, and the next READY/checkpoint. Include critical evidence references and do not hide anomalies, ownership gaps, or approval uncertainty; do not resend full logs or repeat source text. If evidence conflicts, Main retrieves only the relevant delta. Keep immediate execution-state, important-blocker, AttemptOutcome, and required checkpoint updates current when needed.

Where the supported Runtime offers scoped task context, pass an independent task only its approved Objective/Scope/Acceptance Criteria, assigned files, canonical revisions, valid evidence references, allowed actions and stop conditions rather than copying the whole conversation by default. Give the independent Reviewer the original approval and access to fixed Source/test evidence, not only a lead summary. Distinguish reduced duplicate execution from reduced context delivery: a Main with no repeated investigation can still receive excessive progress, inherited context or reporting text. Measure only comparable accessible intervals; do not infer token or cost savings from shorter summaries or elapsed time.

PR body safety (RPL-403): the PR-creation step names each temporary body file with a Writer-unique value (repository + branch, or agent id), never a shared scratchpad name. After `gh pr create` or `gh pr edit`, re-read the body from the PR and compare it with the file that was written. A mismatch stops the step and is reported. A platform-added signature footer is an allowed difference and is named as such. The advisory `scripts/pr-body-key-check.mjs` (exit 0 always) may flag a title/body Jira key mismatch. It is not a gate.

At closure, record implementation, tests/required CI, review/findings, merge, install/Native apply, deployment, and acceptance as separate factual states. Use only the existing Owner merge contract: merge only the exact reviewed HEAD when an explicit valid Owner merge approval covers it, required checks/repository rules and dependencies pass, required findings are resolved or accepted under that same contract, Writer ownership/custody is verified, and the approved scope permits it. After a merge, verify the actual target branch and merge SHA. Exception (RPL-290, narrowed by RPL-316): when the change is not an Owner-confirm item and every report-only merge condition in `instructions/harness.md` 린 개발 기본값 holds (dev integration target including master-as-dev; the risk grade stated in the independent Reviewer's fixed-HEAD verdict, not a Writer or Main self-classification, where ambiguous Owner-confirm items are Owner-confirm; MERGE_READY on that HEAD; required checks and repository rules passing on the same HEAD; rebase merge pinned to the reviewed SHA), that standing Owner approval is the explicit valid merge approval and the merge is only reported afterward. Owner-confirm items are limited to irreversible or real-impact changes: production deployment or production configuration, PROD DB migration (DEV is auto-applied by CD after pre-checks; destructive changes require an approval annotation), main promotion, protected rule files, security/permission/authentication of a real product (service), and secrets. PROD means a DB that holds production traffic or production data; a DB shared with PROD, or one whose classification is ambiguous, is treated as PROD. DEV auto-apply applies only where that repository's CD has pre-checks; without them, Owner confirm is required. A merge to dev is not approval to apply to PROD. Approval-boundary wording in instructions, skills and docs/contracts, internal data-safety logic, general test and contract-test changes, and advisory hooks listed in `owner_confirm_exceptions` are not Owner-confirm by themselves; harness guard and merge hooks and trust roots (hooks/**, scripts/ci/**, owner_confirm_paths) are Owner-confirm. A change that removes or weakens a required check or the protected-rule gate (for example disabling or removing a required workflow, or the rules-snapshot approval workflow/script) stays Owner-confirm like protected rule files. Relay between sessions never creates merge approval (RPL-296). Missing merge approval is `MERGE_AUTH_REQUIRED`; ambiguous authority or unresolved required checks, dependencies, findings, or ownership are `BLOCKED_DECISION`, with reason, impact, options, and one recommendation in the existing decision bundle. Respect explicit prohibitions. A technical PASS, mergeable state, goal selection, or this Skill grants no merge authority. Preserve the independent Merge gate and existing Owner-confirm approval gates. For an API merge of a work branch into the dev integration target (master here) via `gh api -X PUT repos/{owner}/{repo}/pulls/{n}/merge`, always pass `merge_method=rebase` and `sha=<reviewed full HEAD SHA>`; omitting `merge_method` makes GitHub create a merge commit. A dev-to-main promotion is not covered by this exception: it uses `merge_method=merge` (merge commit) and stays an Owner-confirmed PR.

CI 대기와 검수 SHA에 고정한 rebase merge의 실행은 `ci-watch` 스킬(`oh-my-ai pr-finish`)로 한다. 이 도구는 실행 보조일 뿐 병합 권한을 만들지 않으며, 위 병합 조건을 먼저 충족해야 한다.

### 5. Continue through the original acceptance and ticket closure conditions

Implementation completion starts closure reconciliation; it is not an automatic stop. Before final fan-in, the lead checks the affected existing work item's original Acceptance Criteria and Definition of Done against current PR, fixed-HEAD verification/review, and Jira evidence:

- If merged Source is required, continue the existing separately approved Merge gate above when its prerequisites pass, then verify the actual target branch and merge SHA.
- If delivery or acceptance of an unmerged candidate is the original completion condition, preserve it. Distinguish candidate delivery from actual acceptance and obtain the required evidence; do not force a merge.
- After the required acceptance is proven, continue an already-authorized Jira update or transition only under its exact target/action/field scope and the owning workflow. Use section 3 and `work-record-sync` for current-record, concurrency and readback checks. If authority is missing, prepare the exact delta without writing it.
- Track implementation complete, Source merged, candidate accepted, and ticket closed separately. For every required unfinished step, retain its reason, existing responsible role, evidence gap and next action in the current checkpoint and final F1. Isolate a blocked PR/action and continue other independent approved READY work.

Each development session retains its own new work's authorized PR and ticket follow-through; do not routinely transfer it to the session clearing historical PR/Jira backlog. Read-only/status-only calls perform only closure inspection and proposed deltas. A Hook notification or `SessionEnd` event is not approval, trusted completion evidence, or a supported continuation runner and must not trigger Merge, Jira transition, or automatic restart.

Before stopping, reconcile the coverage against current checkpoint/evidence: relevant Lane labels, unqueried or unverifiable `UNKNOWN`, remaining approved READY, existing gates, and the exact stop reason. Stop at the approved Objective boundary, the selected budget deadline, an earlier verified Runtime limit, when complete bounded coverage shows no approved READY remains that can safely proceed, or when remaining `UNKNOWN` coverage prevents safe progress and no independent READY remains (report the coverage gap, not READY exhaustion). A required Owner decision or lane-specific unsafe condition blocks only the affected scope; continue independent approved READY work unless the constraint applies to the whole run. Claim all-READY-exhausted as a normal early stop only after bounded coverage finds no remaining approved READY and no remaining `UNKNOWN` coverage. If coverage remains unknown, state its source and impact; do not claim READY exhaustion or whole-Objective completion. Record actual start/stop timestamps and a checkpoint with completed Slice, next READY or blocker, coverage gaps, evidence, and required Owner decision. The stop record must also state: the stop reason (one of the five legitimate reasons in `adaptive-goal-closure` Stop), the counts of remaining READY, BLOCKED and OWNER_GATE items, and elapsed time against the limit. Primary/Fallback are labels inside this one Checkpoint only (READY→Primary; REVIEW_ONLY or local candidate→Fallback); they do not create a persistent queue, DB, or Scheduler. Never describe a Slice as whole-Objective completion without the Objective's acceptance evidence. Do not claim successful Native invocation, Subagent/Cloud execution, or effective model settings without direct evidence; requested model/reasoning/Fast remain distinct from actual attestation, and unknown is `UNKNOWN`.

## Resolve existing dependencies

Read the actual owning contract before using it; retain its source URI and revision.
Resolve dependencies through the supported runtime discovery/catalog or approved source reader,
not paths guessed relative to the user's current working directory.
If a dependency is unavailable, report that stage BLOCKED/NOT_RUN; keep independent authorized planning open.

For this Skill's own Source, use `https://github.com/ranikun-labs/oh-my-ai/blob/master/skills/dev-main-flow/SKILL.md` as the default approved reference. At bootstrap, use a supported source reader to record the current Source revision and compare it with the version actually loaded in the current Runtime. If Native loading or its loaded version is not proven, report `NOT_RUN/UNKNOWN`; an installed file, descriptor, or remembered prompt is not Native evidence. Reuse a cached Source only when its revision is known and still valid; do not repeatedly fetch an unchanged revision. If Native Apply is not proven but the actual Source is readable and existing approvals permit manual use, label it `MANUAL_READ_APPLY` and stay within that approved scope. If the Source cannot be read, do not claim Apply; block only that stage and continue independent safe work. If the loader, source URL, or source reader is unavailable in an unregistered environment, leave integration as an `OWNER_GATE` and execution `NOT_RUN/UNKNOWN`; do not claim a universal fallback or that the bare call executed.

- Intent and bounded context: existing RPL-113 route/Hook and authoritative task sources.
- Git/work ownership: `git-work-preflight` is consumer-only and may be requested only by explicit `work-start`, `jira-work`, or `manual-review` consumers; this wrapper invokes none of them or the preflight implicitly.
- Execution: existing adaptive-goal-closure SKILL.md; this explicit wrapper request supplies the F4 invocation, while its Objective, ownership, Runtime, and mutation gates remain unchanged.
- Handoff: existing handoff-prompt SKILL.md and owning Handoff/Association contracts.
- Korean results: existing engineering-communication-ko SKILL.md and its advisory checker.
- Runtime/authority/cost: existing capability and private-policy contracts when available.
- Design: UI·화면·UX 카피·장식 그래픽·모션 작업이면 [design](../design/SKILL.md).

Do not implement a router, scheduler, claim store, handoff transport, report parser,
or a duplicate dependency body here. Do not copy private policy into this public Skill.

## Read-only status and planning requests

For a status, design-only, or recommendation request, identify the caller's actual Workstream, Lane, existing Primary, repository and valid approval scope. Obtain missing facts from bounded authoritative sources; do not infer Lane or ownership from a directory name. Check current user functions, unfinished Objective criteria, relevant Jira/PR/HEAD/CI/review and dependencies. Reuse unchanged valid evidence. Check targeted incoming handoff references through existing Issues/links/records. An absent search result is not proof of no work, no handoff, or a released Writer.

Keep three facts distinct in the final F1: current capability, one recommended next user goal with effect/prerequisites,
and executable approved READY items. Recommendations and READY are not interchangeable.

## One Owner decision bundle

After goal selection, collect only unresolved product contracts and new authority needs.
Keep existing valid approvals; do not ask again merely because a new session or Slice starts.
A selected goal is not YOU-CORE delegation, Actor dispatch, Jira mutation, or Git-write approval.
Unknown original Writer Task/branch/worktree custody blocks writes to that original scope, not an isolated local candidate authorized under section 4 or other safe READY work.
Do not create Jira, reassign a Writer, or edit another Writer's worktree.
Before asking the Owner, apply the decision order in `docs/harness/communication-spec.md` §6.2.2.
During a goal run, do not end the turn with a question while READY work remains or before bounded coverage; bundle the question and continue with the next READY item.

## Existing F4 gates (apply during full continuation)

The direct full-wrapper invocation supplies explicit F4 intent as defined above. A status/design-only request, an approval-only message, or goal selection without that invocation remains planning. Still require a valid approved Objective/Scope/AC and all source playbook gates before entering execution. Pass exact Primary, source revisions, approvals, allowed writes/tests, budget and existing ownership evidence. Do not reproduce or replace the F4 dependency's execution contract.

## Generic handoff through the existing owner

This applies to another Writer, session, Lane or Workstream, not only AI-to-Normal.
Distinguish product-contract/task handoff from Source Writer-session succession.
Use the existing handoff-prompt human-controlled preparation and review process.
Supply confirmed references and missing-field checks as inputs; do not auto-promote a summary,
read raw transcripts, auto-send a Worker contract, or replace its template with a new schema/validator.

Minimum contextual facts to provide to that existing process:
Source/Target Issue, From/To role or Lane, ContractRef/revision, Source HEAD/CI/Review,
handoff kind/state, acceptance conditions and NextAction. Treat these as supplied context for the existing human-reviewed template, not a new schema or Jira fields.
Treat handoff as applicable across Writers, sessions, Lanes and Workstreams. Never treat a product/task handoff as Writer succession.
The intake labels below are not aliases for handoff-prompt lifecycle_status or review_state.
Preserve its Context Preflight, unresolved markers, Human Review and manual-transfer template.

PREPARE: evidence, Target, or required contract/review is incomplete.
READY_FOR_ACCEPTANCE: required source evidence and acceptance conditions are ready; Target has not accepted.
ACCEPTED: the authorized Target has freshly checked the exact contract/revision and explicitly acknowledged it.
If Target identity/Issue or acknowledgement is unknown, do not claim acceptance or completeness.
Changed contract/revision requires fresh acceptance under the owning contract.
Product/task acceptance does not release the original Writer, transfer a branch, mark Jira Done,
approve new implementation, or authorize merge/deployment.

## Mandatory service and function-first Korean F1 on every path

This is the final user-facing section for every explicit `$dev-main-flow` workflow. Use the existing `engineering-communication-ko` Skill and advisory checker; do not implement, replace, or bypass either. If either dependency cannot be read, mark it `BLOCKED/NOT_RUN`, still provide the F1 fields from verified facts, and do not claim an advisory PASS. Honor an explicit response-format request while preserving these facts. The F1 contract does not change read-only boundaries or grant F4, Jira, Git, Runtime, Merge, install, or deployment authority.

When an actual direct Skill workflow emits this F1, require the optional AI-status check, including when Main is the only participant. Pass the real participant IDs and `complete`, `partial`, or `unknown` coverage from observations already available in the run. In full F1 mode this is an additional check to the canonical eight sections. For a concise AI-status-only check, use the explicit `AI_STATUS_ONLY` mode and report it as partial; never call it a full F1 `PASS`. Do not enable the check because the report body quotes `$dev-main-flow` or a Skill name.

The lead accepts responsibility for returning the participant facts to Main; it does not create a participant Registry or infer Agent execution from a Skill citation. This repository has no executable F4 caller that automatically supplies `requireAiStatus`, `observedParticipants`, or `observationCoverage`. Until such a caller exists, the Skill-directed report step must pass the options explicitly to the existing checker CLI/API, and automatic invocation or complete coverage remains `UNKNOWN` when its evidence is unavailable. Do not add an F4 engine to close this integration gap.

Lead in plain Korean that a colleague outside the conversation can understand without reading earlier chat. Start with the service and product function, then say what users can do now. Separate cumulative capability from this run's actual change. State `이번 실행에서 새로 구현한 제품 기능은 없습니다.` only when no product or Skill behavior was implemented or changed and the work was limited to research, documentation, Jira metadata, handoff, test preparation, or verification of unchanged behavior. If product or Skill behavior changed but is still an unmerged candidate or unavailable in a supported Runtime, name the actual change and report Source, merge, Native/apply, usability, and deployment states separately; do not label it zero merely because it is undeployed. Do not describe preparation, a closed Jira item, a changed document, or a test result as a new product function. If facts are missing, include the field and mark it `UNKNOWN`, `BLOCKED`, `NOT_VERIFIABLE`, or `NOT_RUN` with the reason.

For each service/function, report these facts in this order:

1. Service and product function, with the capability users can currently use.
2. What this run actually changed; state zero new product functions when applicable and distinguish prior capability from this-run delta.
3. Implementation, test/verification and CI, review, Merge, documentation, and deployment states separately, using the existing F1 contract's status rules and evidence.
4. Functions unavailable or unverified and the specific reason. Distinguish source prepared from source merged, Native-loaded/applied, usable in the supported Runtime, and deployed.
5. Next user goal, first action, responsible Lane, and required conditions/prerequisites. Keep the recommended next goal separate from executable approved READY work; include relevant coverage labels, remaining `UNKNOWN`, and the factual stop reason.

Show the required F1 fields for each service/function in one table, one row per service/function, with these columns: 기능명, 사용 가능 범위 (what users can use now and where), Gate 상태 (the existing five Gate states), 다음 목표. Keep the detailed facts above the table; the table does not replace them.

Always state the current Merge status and, if unmerged, why and what Owner decision or action is needed next. If merged, provide the verified target branch and merge SHA.

When no approved READY remains, recommend one next user goal, its benefit, and the exact Owner decisions or prerequisites needed to make it READY. Do not execute or silently add that goal to the current approved Objective. If a lane is blocked, report the unaffected next READY separately. Put Jira, PR, SHA, test counts, and links below the function result as evidence. Do not invent PASS states or fork the RPL-119 checker.

Before returning, check that a third-party reader can answer: what product function exists, what changed in this run, what is usable or unavailable and why, and what happens next. If any answer is missing, revise the F1 before sending it.

## Evidence levels and stop boundary

Record separately: Source exists; actual instruction loading; Skill discovery;
Native invocation/apply; actual Subagent execution; Objective Goal Closure; final service F1.
Manual Read/Apply, a descriptor prompt, or a successful Source fixture is not Native invocation evidence.
A local CLI probe or this session's Subagent is not a new Normal/AI Cloud session.
Requested model/reasoning/Fast is not effective attestation; unknown remains UNKNOWN.

This temporary Skill can be removed or replaced only after an approved default entry covers the same behavior, including the mandatory function-first Korean F1 for every explicit workflow. Removal or replacement requires its existing Source Owner; do not silently drop this output contract or create a second control plane. This source change does not prove that installed copies or supported Runtimes have been updated.
