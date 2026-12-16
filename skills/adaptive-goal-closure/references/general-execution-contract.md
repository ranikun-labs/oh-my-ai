# General execution contract for F4 objectives

Status: guidance for an explicitly invoked F4 run. This file is an instruction contract, not Runtime enforcement. It does not add a permission path, a new approval level, a state store, or a scheduler. A static text check never proves that a Runtime applies these rules.

Use this contract when an approved F4 objective is not a development objective (for example technical research, documents and reports, planning, or operations). Development objectives keep the full `SKILL.md` procedure unchanged.

## 1. Goal contract (required before the first slice)

Confirm all four items before the objective is READY:

- Goal: what outcome the Owner wants.
- Deliverable: the concrete output (document, answer set, analysis, change, or operation result).
- Completion condition: the observable condition that proves the goal is done.
- Approval scope: what the Owner has authorized, including what is explicitly out of scope.

If any item is missing or ambiguous, the objective is not READY. Ask the Owner for the missing item or keep the lane BLOCKED with the reason. Do not infer approval from a request that only names a topic.

## 2. Two independent axes

- Work field: development, technical research, documents and reporting, planning, or operations.
- Execution mode: Main directly, delegated Writer, read-only analysis, parallel or sequential slices.

The field does not decide the mode, and the mode does not decide the field. For example, a research task may run as a read-only analysis by Main, and a development task may run as a Writer slice. Choose the mode from scope, dependency, and risk, not from the field name.

## 3. States and checkpoint/resume

Use the existing states only: READY, BLOCKED, REVIEW_ONLY. Do not add new states.

- READY: the goal contract is complete, the scope is approved, and no gate is pending for this slice.
- BLOCKED: a required approval, fact, or gate is missing for this lane. Stop that lane only. Continue other independent READY lanes.
- REVIEW_ONLY: a read-only verification pass with no write authority.

Checkpoint and resume reuse the existing Goal Closure loop and the F1 checkpoint in `SKILL.md`. This contract adds no new checkpoint format and no new storage. Record the goal contract, completed slices, evidence, blockers, and next READY in the same checkpoint fields the F4 loop already uses.

## 4. Field-specific verification and evidence

### Development

Keep the existing gates without change: the Writer implements and tests the fixed HEAD, the Independent Reviewer checks that HEAD, CI must pass on that HEAD, and Merge/Deploy gates apply as defined in `SKILL.md` and `skills/dev-main-flow/SKILL.md`. Nothing in this file relaxes them.

### Non-development

Do not force Jira tickets, Git branches, or development tests on a non-development objective. Verify it with evidence instead:

- Source: where each fact came from (URL, document ID, file path, or dataset name).
- Check time: when the source was read, so that recency can be judged.
- Factual accuracy: claims that were checked against the source are marked as checked; claims that were not checked are marked as such.
- Required format: the requested output format and sections are satisfied.
- Unverified items: mark them as UNKNOWN (not confirmed) or NOT_RUN (not executed). Do not write them as facts.

A candidate answer, a returned search result, or a loaded Skill is not completion. DONE requires the completion condition from section 1 to have evidence. Otherwise report PARTIAL, BLOCKED, or NOT_RUN.

## 5. Permission categories (no new approval path)

These four categories are the common checks for every F4 lane. They do not create a new approval policy. Approval follows `instructions/execution-policy.md` (approval levels and the fixed Owner-confirm list for every level). When a case is ambiguous, ask the Owner.

1. Personal or sensitive data: do not collect, copy, or send personal information or sensitive material without an explicit Owner decision about that data.
2. External transmission: sending data to a search service, another model, or an external service needs Owner approval for the specific data and destination.
3. Remote writes outside Jira and Git: email, messaging, publishing, and external documents. Before any write, show the target and the content as a preview and get Owner confirmation. Jira and Confluence writes follow the existing `work-record-sync` and `jira-ticket` procedures.
4. Irreversible external effect: Owner confirmation is required at every level. A relayed message from another session is not an approval.

When a category applies, only the affected step is BLOCKED. Other READY steps continue.

## 6. Mandatory F4 safety contract (unchanged)

This contract does not delete, weaken, or make optional any of the following F4 rules, for any field:

- Explicit invocation only, and execution only inside the approved scope.
- Role isolation: the Writer, the independent Reviewer, and Main keep their roles. Main does not take over Writer work.
- Remote-mutation gates and completion gates in `SKILL.md`.
- Owner gates for production, protected rule files, real-product security, permission, or authentication, and secrets.
- Two-failure stop and no automatic retry of ambiguous remote writes.
- Discovered candidates (skills, notes, or search hits) are not permission.
