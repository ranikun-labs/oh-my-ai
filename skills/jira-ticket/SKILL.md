---
name: jira-ticket
description: "Use for an explicit request to create one Jira ticket from a valid Ticket Contract. Runs the Jira MCP-backed Create Workflow: capability gate, duplicate search, contract preview, current-preview approval, one Create request, and returned Issue verification."
metadata:
  source: born-here
  summary: Jira MCP-backed Create Workflow로 중복·승인·반환 Evidence를 fail-closed 처리
  routing:
    visibility: optional
    risk_level: medium
    task_types:
      - jira_ticket_planning
      - jira_ticket_create
      - jira_backlog_planning
    triggers:
      - kind: keyword
        values:
          - jira ticket
          - jira backlog
          - Jira 티켓
          - Jira 백로그
          - Confluence 명세
      - kind: intent
        values:
          - plan_jira_ticket
          - create_jira_ticket
          - plan_jira_backlog
    keywords:
      ko:
        - Jira 티켓
        - Jira 백로그
        - 티켓으로 정리
        - 티켓으로 만들어줘
      en:
        - jira ticket
        - jira backlog
        - create jira ticket
    use_when:
      - 명시적으로 Jira Ticket을 생성하거나 Ticket Preview 또는 Backlog 분해를 요청한 경우
    do_not_use_when:
      - Jira 연동 방식 설명 또는 Jira Issue와 무관한 일반 계획만 요청한 경우
    requires:
      - explicit_jira_planning_intent
---

# Jira MCP-backed Create Workflow

`jira-ticket`은 하나의 검증된 Ticket Contract를 안전하게 Jira Issue로
만드는 optional workflow다. MCP/Plugin이 실제 검색·생성을 수행하고, 이
Skill은 계약·순서·승인·중복 방지·Evidence 검증만 담당한다.

```text
jira-ticket Skill
  -> Contract / Duplicate / Preview / Approval / Evidence gate
Codex·Claude Jira MCP/Plugin adapter
  -> jira.search / jira.create capability and runtime tool invocation
Jira MCP/Plugin
  -> search and create
```

이 Workflow는 direct endpoint 호출, credential 저장, 자체 SDK가 아니다.
`jira-work` Read Workflow, Jira comment·status transition, Local Git
Lifecycle, Merge·Release·Deploy도 수행하지 않는다.

## Best-effort telemetry

```bash
if [ -x "$HOME/.local/bin/harness-event" ]; then
  "$HOME/.local/bin/harness-event" emit \
    skill-start \
    --skill jira-ticket \
    --runtime "${HARNESS_RUNTIME:-codex}" \
    || true
fi
```

Telemetry failure does not alter a Workflow gate. Ticket body, Issue Key, raw
MCP output, credential, token, Cloud ID, and account ID are never telemetry.

## Intent and scope

Start only for an explicit request such as `이 작업 Jira 티켓으로 만들어줘` or
`Jira 티켓 만들어줘`. A possibility question remains suggestion-only.

Single Ticket mode can create at most one Issue after the gates below. Backlog
mode remains a planning preview: each child needs its own valid Contract,
duplicate search, Preview, and current-preview approval before it can create.

## Ticket Contract gate

Use `templates/ticket-contract.md` for the immutable 14-field Contract:

```text
Summary
Context
Goal
Source of Truth
In Scope
Out of Scope
Acceptance Criteria
Repository
Base Branch
Expected Branch Name
Dependencies
Verification
Do Not Touch
Definition of Done
```

`Decision Required`, `Repository Required`, `Base Branch Required`, and `Not
Verifiable` are blocking sentinels. Missing, whitespace-only, unresolved,
contradictory, or source-conflicted fields also stop before search and Create.
Source order is Accepted Decision, Canonical Repository Product and
Architecture Documents, Confluence Specification, Explicit User Request,
Handoff Candidate, then Current Conversation. Unread content is `Not
Verifiable`; a URL is not evidence by itself. The canonical source name is
`Canonical Repository Product and Architecture Documents`.

Issue Type must be a semantic Epic, Feature, Story, Task, Bug, Research, or Tech
Debt candidate. Otherwise use `Issue Type Decision Required`. **Branch-name fallback** preserves the returned Issue Key only after verification:
`feat/<ISSUE-KEY>-<slug>`, `chore/<ISSUE-KEY>-<slug>`,
`fix/<ISSUE-KEY>-<slug>`, `research/<ISSUE-KEY>-<slug>`, or
`refactor/<ISSUE-KEY>-<slug>`; it never creates a branch.

## A. Capability Gate

The runtime adapter checks the active Codex·Claude Jira MCP/Plugin and exposes
only these semantic capabilities to this Skill:

```text
jira.search
jira.create
```

The Skill must verify that both capabilities are actually connected for this
session, that the intended project is `RPL`, and that this check produced
evidence. Static runtime metadata describes possible support; it never proves
current connection state. Do not place runtime-specific tool function names in
this contract.

The canonical runtime entry is `oh-my-ai jira-ticket --json <protocol-input>`.
It emits `jira.search_required`, accepts the runtime-normalized search result,
emits a Preview and `preview_id`, accepts an approval object, emits
`jira.create_required`, then accepts the runtime-normalized Create result.
Codex·Claude adapters execute the actual MCP/Plugin Tool between these steps
and return `tool_call_count`, capability evidence, and Jira Site Origin; the
Core never receives a runtime Tool function name.

Jira Site Origin source (RPL-568): pass the origin as `runtime_evidence.jira_site_origin`
with `runtime_evidence.jira_site_origin_source`. Only `mcp_resource` (read from the
connected Atlassian resource, not typed by a person) counts as verification evidence;
`manual` or a missing source makes the Create result `not_verifiable` even when its
URL matches the origin. Claude adapter procedure: take the origin from the `url` of
`getAccessibleAtlassianResources` and use the Create response `self`/`webUrl` only as
a cross-check, then pass `jira_site_origin_source: "mcp_resource"`. Trade-off: a
cross-check against the same Create response does not independently prove the origin.

If either capability is unavailable or connection evidence is missing, stop:

```text
Mutation: 0
Create Attempted: false
Result: Not Verifiable
Allowed Next Step: Jira MCP 연결 또는 수동 Contract 검토
```

## B. Duplicate Search

Before every Create attempt, call `jira.search` exactly once using the Summary
keywords, Product, Repository, Area, related PR/Branch/Decision, a supplied
existing Issue Key, creation-time range, and a stable Contract fingerprint
candidate. The fingerprint is search evidence only; do not add a Jira Product
field for it. The search covers the whole RPL project (JQL), is never limited to
one Epic, parent, or session, and includes tickets without a parent. The same
scope applies when investigating related work without creating a ticket.

| Search conclusion | Required action |
|---|---|
| Exact existing Issue | Reuse it; Create 0. |
| Similar Issue | Human decision required; Create 0. |
| No Issue | Show the Create Preview. |
| Failure, timeout, partial, or unclear | Not Verifiable; Create 0. |

## C. Ticket Contract Preview

Use `templates/mcp-create-preview.md`. Before approval it must show all 14
Contract fields, capability state, duplicate result and reuse candidate,
expected Product/Repository/Area, Assignee/Priority/Label, and `Mutation: 0`.
Preview Evidence must state that no Create call has run. Keep Preview Evidence
separate from Write Evidence.

Before the Preview, confirm the work has its own completion criteria, separate from its parent and existing issues; if not, record it in the existing ticket instead of creating one.
The Preview also states a parent decision and related links (Governance v1.4 §3.8):
the parent key, or `none` with a one-line reason; and the related issues to link
(key and link type), or `none`. Parent is the goal this ticket serves. Issue Link is
related or ordering work, within or across products, never a substitute for a parent. When no
fitting goal exists, `none` is allowed; do not force a parent or create an Epic only
to fill it. Do not guess a key. A child or sub-issue without a parent key still stops
(E). This decision is Preview content for the procedure; the CLI does not enforce it.
Links and the `none` reason are not covered by `preview_id`; report them with the result.

## D. Current-preview human approval

Only a current Create Preview's explicit approval object authorizes one Create
call:

```json
{ "status": "approved", "preview_id": "<current SHA-256 preview_id>" }
```

The `preview_id` is SHA-256 over canonical Contract, Create Metadata (including
Technical Labels), duplicate
search/reuse result, Branch/PR/HEAD, runtime, and capability evidence. A
Contract, Metadata, or search-result change invalidates earlier approval.
Approval level (`delegate` included, `instructions/execution-policy.md`) never replaces this
object. Do not infer approval from general positivity, a previous session, Contract
edits, `검토해줘`, or `계속해`. Rejected, missing, or stale approval leaves
`Create Attempted: false` and `Mutation: 0`.

### Standing scope (RPL-225): Task and Bug, on the §8.3 path

Inputs go on `start` only: `approval_level` and `authority`.

- Level: the entry point resolves the configured level with the same policy as the CLI (`HARNESS_APPROVAL_LEVEL`, then the profile) and caps the request to the stricter of the two. A request can only lower the configured level. A missing or unknown request is `careful`. Search re-applies the cap, so editing the saved state cannot raise it.
- Authority is structured: `{kind: "standing_scope", requester, project: "RPL", issue_type: "Task" | "Bug", action: "create", scope, revocation, authority_ref}`. One authority covers one type: a Task authority never approves a Bug, and the reverse is refused too. `authority_ref` is a DEC number or a Jira comment ID (for example `RPL-225 comment 12140`). It must equal `metadata.task_83.authority_ref`, and `task_83.authority_kind` must be `standing_scope`.
- Core checks form, required fields, and the match only. It cannot verify that the Owner actually gave the instruction. That trust sits with the authority record and the runtime.

- Per-Preview approval is skipped only when every check holds: RPL Task (10010) with §8.3 effective, or RPL Bug (10012) with §8.3-X effective (E.3), not a sub-issue (`sub_issue`), structured authority valid, no write restriction (`write_restricted` or `read_only` on the metadata, or `write_restricted` on the authority), duplicate search `none` on the first result after Start, Metadata valid, request ID still available, the Start checks re-run right before approval, `approval_level` not `careful`, and not Target mode.
- The synthetic approval passes the same checks as a per-Preview approval (Preview hash, consumption ledger, request ID reservation, Metadata recheck). Evidence shows `approval_source: standing_scope` and `authority_ref`.
- An approval object carrying `authority`, `source`, or `authority_ref` is refused. Standing approval is created only by the Search-stage decision.
- `approval_level` and `authority` are inside the Preview hash. Changing either invalidates an earlier approval.
- Sub-task is unimplemented. Any ineligible item falls back to per-Preview approval. A Bug blocked by E.3 (evidence, body, start date, Assignee, Reporter) stays blocked: per-Preview approval does not waive it.
- Bundles do not use standing scope. Their children cannot be §8.3 items, so a bundle keeps per-bundle approval.
- Duplicate checks, Metadata validation, Create once, and result verification are unchanged.
- Write restriction: `write_restricted` or `read_only` counts when given on the Start input, on the metadata, or on the authority. Only absent or `false` allows standing scope; any other value, including the string `"true"`, refuses it.
- Limit: writing an original Start state back after `similar` counts as a new Start. The code cannot tell it apart from a fresh Start, so reuse of a decided Start state is a human process rule.
- Limit: the code checks the form and presence of `scope`, `revocation`, and `requester`. It does not read the scope text or whether the authority has been revoked.
- The Create report records `authority_ref`, so the Owner can check the basis afterwards.

## E. Create

The minimum Create input is Project, Issue Type, Summary, Assignee, Priority,
Product, and Primary Repository. On the Legacy and §8.3 paths, Priority is not
required when the live Create Metadata `fields` has no `priority` (RPL-569): the
Preview shows `null` and the request omits it. A missing, whitespace-only, or `Not
Verifiable` value is a hard stop before Search or Create:

```text
Create Attempted: false
Create Call Count: 0
Mutation: 0
Verification Status: NOT_VERIFIABLE
Allowed Next Step: 누락 Metadata 보완
```

Branch, Current HEAD, and Area remain Description evidence, not minimum Create input.
Area is recorded when supplied; when absent the Description shows `Not Verifiable` and Create is not stopped (RPL-532, Governance v1.4 Foundation basis).

When the work is a child of an existing parent issue (work-assignment), include the
parent key (`RPL-<number>`) in the Preview and Create input. Do not guess it; a
missing or malformed parent key is a Create 0 `not_verifiable` stop. A sub-issue
(`sub_issue: true` or a `하위 작업` type) without a parent key also stops before Search
and Create; never create it as a new top-level issue.

After approval, derive the Create request only from that approved canonical
Preview Snapshot; do not reread mutable Contract or Metadata. Technical Labels
are canonicalized as a trimmed, deduplicated, lexically sorted set, so their
order is not meaningful but an addition, removal, or value change is stale.
Call `jira.create` exactly once with Project `RPL`, Issue Type,
Summary, Description, Assignee, Priority, and needed technical Labels, minus
those not on the live Create screen, plus the approved `issue_type_id`. No
custom field is created or sent on this path. Description order (human-readable first, machine
contract last; card format source is `docs/harness/communication-spec.md` §4,
not copied here):

1. Optional top card from `metadata.card` (`one_line`, `when_done`, `now`,
   `owner_todo`). Provide all four or none; a partial card is a hard stop
   before Search/Create. The card is part of the approved Preview Snapshot.
2. The metadata header below, directly under the card (first lines when no card):
3. Reading body (왜 하나 / 무엇을 하나 / 끝났다고 보는 기준 as `- [ ]` / 관련 티켓),
   rearranged from the Contract fields, never new content.
4. All 14 Contract fields under a final `### 상세 배경` section, in a `<details>` block when a card is present. Fold and checkbox are not required: if the tool flattens `<details>` or `- [ ]` (verified on this site via editJiraIssue html: expand becomes plain text, task list becomes bullets), the bottom `### 상세 배경` section and plain lists are the accepted fallback.

```text
Product:
Primary Repository:
Area:
Assignee:
Priority:
Branch:
PR:
Current HEAD:
```

Product and Repository remain required Description facts; Area is an optional
Description fact. Generic Labels do not replace them. Append all 14 Contract fields to the Description. Record the
actual invocation only in Write Evidence.

**Legacy Create evidence (RPL-569).** The default Legacy path also needs live Create Metadata before Search. The runtime adapter must fill `metadata.create_metadata` from the actual Jira Create Metadata: `source=live_jira_create_metadata`, `project`, `issue_type` and `issue_type_id` (known Type ID only), `observed_at` (60-minute max age), `can_create=true`, and `fields` that include `summary`, `project`, and `issuetype` as required, plus, only when `priority` is on the Create screen, `priority.allowedValues` containing the sent Priority. A required field that this path does not fill passes only when `hasDefaultValue` is `true`: Jira fills it, and the Preview lists it in `jira_filled_fields`. It blocks when `hasDefaultValue` is `false`, missing, or not a boolean, or when `defaultValue` is present but empty (`null`, `""`, `[]`); an absent `defaultValue` key does not block. Missing or empty evidence (`fields: {}`) is BLOCKED before Search, and the evidence is checked again at approval. Bundle children follow the same rule.

**Product and Component are not accepted on Legacy (RPL-569).** When the live screen requires Product `customfield_10108` or Component `customfield_10109`, Legacy and bundle stop before Search. A Task goes through §8.3 (section E.2), which reads the saved options back. A Bug goes through §8.3-X (section E.3). Any other type needs type-specific activation (유형별 활성화 필요, Owner decision), and the block message says so even when default information is missing. `metadata.create_fields` is refused on every path; do not use it to get around these contracts.

**Not on the Create screen.** On Legacy, bundle, and §8.3, Assignee, Labels, and Priority missing from the live screen are listed in `fields_not_on_create_screen` and omitted from the request. The final report lists the supplied ones in `fields_not_sent`; tell the user they were not set on the Issue.

**Create 400.** The adapter passes `http_status: 400` and Jira's `field_errors` (`{fieldId: message}`). The report's `create_failure` classifies each field (`required_field_missing`, `field_not_on_screen`, `invalid_field_value`, or `unclassified`). Stop after that one call: no automatic retry, and the result stays `possibly_applied` until a new duplicate Search.

## E.0 Ticket writing rules (RPL-198)

Card format and body order: `docs/harness/communication-spec.md` §4 (the only
source; do not copy it here). Common Korean wording: `engineering-communication-ko`.
This section holds only Jira-specific rules. Before/After examples:
`templates/ticket-card-examples.md`.

- **Title (Summary):** one sentence that shows the result or purpose and the
  reason. No title made only of an internal step name or a file name. Do not put
  the Jira key in the title (it does not exist yet); branch, commit, and PR
  titles do carry the key. No character-count rule; existing titles are not
  rewritten.
- **Depth by type:** Task/Tech Debt: card + short reason + checklist. Feature:
  add user-visible change and scope. Bug: add current vs expected behavior and
  reproduction. Research: add the question and what decision the answer feeds.
  High-risk (security, data, approval, production): add impact, rollback, and
  Owner decision lines. Depth is more fields filled, never fewer of the 14.
- **Linked documents:** link only URLs actually opened in this session and add a
  one-line description. A link-only ticket whose scope cannot be understood from
  the Jira text itself is not ready; unread URLs stay `Not Verifiable`.
- Card and body rearrange Contract content; they change no gate: Preview,
  approval, one Create, duplicate guard, and no automatic retry stay as written.

## E.1 G3 Target Create — optional, activation-gated

**Legacy Create remains the default until §8.3 is effective.** After §8.3 is effective, the default for RPL Task is the **§8.3 발효 후 Task 한정 Target** path (section E.2 below); other Issue Types stay Legacy, except Epic, which is created only through the Target path (see the Epic subsection below). The runtime selects §8.3 by supplying `metadata.task_83`. A request without `metadata.target_create` or `metadata.task_83` MUST produce the existing Legacy `jira.create_required` payload, plus the approved `issue_type_id` and minus fields not on the live screen (section E). Target mode is **preparation only** until Jira Admin/Owner separately approves G3 activation. This Skill/PR does not authorize a test Issue, Admin change, or Cutover.

**Epic (RPL-532).** An Epic is created only through this Target path. Legacy Create never substitutes for it.
- Target fields: Product `customfield_10108` and Component `customfield_10109` (required options), Concern `customfield_10110` (optional, 0–3).
- Start date `customfield_10015` is required with no default. It is supplied in `supplemental_fields` as a valid date and is never defaulted. Missing or invalid means BLOCKED before Search (Create 0).
- An Epic without `metadata.target_create` stops before Search and Create (Legacy bypass and §8.3 fallback are not allowed).
- Legacy `customfield_10042`–`10044` are never sent. Supplying one as a supplemental value is BLOCKED.
- Read-back also compares the start date with the approved value; a mismatch is quarantined (no automatic retry).
- Prerequisite before any Epic activation (not relaxed here): the trusted gate's Read and Origin allowlists do not yet include the Epic start date `customfield_10015`. Add it under an Owner-approved Epic contract.
- The Description header records `Request ID: <id>` (same form as the Canary, RPL-129). The ID is evidence only, not an atomic duplicate guard. Atomic reservation comes from the durable Intent ledger. This Skill adds a serial Writer, a duplicate Search before Create, and Read-back after Create to compensate.
- Gate state: the live Epic Create metadata does not contain the Legacy fields. The trusted gate and this Target path only allow that omission for Task, so the Epic Create lane stays BLOCKED until an Owner-approved type-specific Legacy-omission contract exists. Existing Epics are not retro-fixed.

Only Owner-supervised, **one Writer, serial Create** may enable `metadata.target_create.mode="single_supervised"` when all of the following are externally verified and supplied to Core:

- Live Jira Create metadata for the exact `RPL` Issue Type, with the **Legacy Product/Component/custom Labels no longer required and default-free**, new Product/Component required, and Concern optional; supported types are Epic/Task/Feature/Bug/Research. Story/Subtask/Tech Debt are not eligible.
- Exact verified option pairs (`id`, `value`) for `customfield_10108` Product, `customfield_10109` Component, and 0–3 distinct `customfield_10110` Concern options. An unknown value, unsupported type, or stale metadata blocks **before Jira Search/Create**. The runtime adapter (not user prose alone) must supply `source=live_jira_create_metadata`, `observed_at`, exact field requirements, explicit default-free Target fields, option/array-of-option schema, and `allowedValues`. Supported type names must map to their exact known Type ID; missing IDs are not evidence. The allowlisted date/people supplemental fields also require actual schema/required/default metadata and valid approved values when required without defaults. A default flag alone is insufficient: any relied-on supplemental default must have an actual schema-valid value, and contradictory Legacy defaults block. The adapter must resolve other required inputs (including reporter/actor/system assignee) from actual Create metadata; unsupported required fields must block, not be invented.
- Separate G3 Owner `cutover.approval_ref`, `activation_ref`, effective-from/to and runtime request time, verified Reader/Board/Automation/Rollback/Ledger readiness, and stable `request_id` + `ledger_ref`. These must be actual evidence; an invented reference or `true` flag is NOT approval.
- Verified connected capabilities `jira.search`, `jira.create`, `jira.read`, `jira.intent.persist`, and `jira.origin.persist`. Capability advertisement alone is insufficient. Activation and metadata freshness are checked against the actual runtime clock; caller `request_time` is only bounded skew evidence, never the activation clock.

**Target workflow (semantic actions, runtime adapter executes external persistence and Jira):**

1. Existing duplicate Search → current Preview → one explicit `preview_id` approval. The Preview SHA binds Target field IDs/options, live metadata, G3 activation, and Create request ID. Altered selection/metadata invalidates approval. Immediately before emitting Create after Intent persistence, recheck the same approved Snapshot, current metadata/capability evidence, and actual activation window. A fresh but different metadata snapshot requires a new Preview and approval.
2. `jira.intent_persist_required`: store a **durable pending Intent before Create** with unique `create_request_id`, activation and approved Preview reference. Accept `intent_result` only when persisted with matching IDs, activation, approved Preview, `created_new=true` (unique new Intent, **not an existing/replayed request ID**) and durability evidence. Duplicate Intent/replay must stop instead of calling Create again. No Create if it fails.
3. `jira.create_required`: use approved Snapshot only. Send Target Product/Component/Concern field IDs plus approved nonclassification fields, never legacy Product/Component/custom Labels. Generic technical `labels` remain distinct.
4. `jira.read_required`: GET the returned Issue and confirm IssueKey/Type and **actual saved Target option IDs**. The approved Snapshot hash and the exact Create-returned IssueKey/URL stay fixed through Create, Read, and Origin. An explicitly returned null/empty Concern means no selections; an omitted or malformed Concern field is not verification. Origin `verified_fields` contains only Target fields actually read and compared, not unread supplemental inputs. On mismatch, absence, timeout, or uncertain Create, quarantine and never automatically retry or silently fall back to Legacy.
5. `jira.origin_persist_required`: persist IssueKey + request ID + `Origin=target_create`, `Phase=create_ready`, `ReadAuthority=target`, `WriteAuthority=target` in the approved ledger. Report success only on matching `origin_result` with `origin=target_create`, activation/Cutover references and durability evidence. Immediately after Jira Create, mark mutation as **possibly_applied**, never `0`, until Read and Origin finish. Failure means `UNKNOWN_ORIGIN`, `none/frozen`.

Runtime must preserve the Intent/Origin ledger as a versioned, durable source that the actual Reader/Board/Automation consume. This code **emits semantic actions; it does not provide a production ledger adapter**, change Jira Admin fields, or itself perform remote actions. `approval_ref`, `activation_ref`, and `readiness` are preconditions supplied after independent verification, not generated by the workflow. JSON state/receipts and Preview hashes are integrity checks, not signatures or proof of external approval. A trusted adapter must authenticate these references, own durable Intent CAS/replay protection and Origin receipts, and revalidate live Jira evidence before executing emitted actions. None of that production adapter/ledger/Reader/Board/Automation implementation is supplied here.

## E.2 §8.3 일반 Task 경로 (Governance v1.4 §8.3)

Applies to RPL Task (`issuetype` 10010) after §8.3 is effective. Bug uses the same path with the extra rules in E.3. The runtime supplies `metadata.task_83` with `effective` (`status`, `effective_from`), `authority_kind` (`registered_request` or `standing_scope`), `authority_ref`, `request_id`, `selection` (Product, Component, 0–3 Concern options), and `create_metadata` (`source=live_jira_create_metadata`, `observed_at`, `can_create`, `fields`).

- **Effective gate:** `status` other than `EFFECTIVE` (including `PROPOSED` or null) or a null or future `effective_from` blocks before Search and Create. Legacy is **not** used as a fallback for a request that asked for §8.3.
- **Effective mapping (runtime side):** the runtime sets `status=EFFECTIVE` only when `effective_from` in the docs `main` frontmatter of `docs/governance/portfolio-work-management-governance.md`, which adopts §8.3, is non-null and at or before now. The `effective_from` of `jira-field-taxonomy.md` dates an older contract and never proves §8.3. An accepted, "수락됨", or other non-effective state never maps to `EFFECTIVE`. Values on unmerged branches are never read. If the file, the date, or the `main` SHA is missing, unreadable, or unclear, do not set `EFFECTIVE`: Task, Bug, and any other rule count as not effective until confirmed.
- **A document date does not cover every rule in it:** a section, issue type, or value with its own status follows that status, not the document's `effective_from`. Own status means a frontmatter effect key for that rule (such as `extension_status`), or text saying that rule itself is 미발효, 예약, or suspended. Do not treat it as in force while that status is not in force or its own date is missing or in the future; the earlier rule stays. On 2026-12-23, Sub-task (`subtask_extension_status: proposed`) keeps its existing approval path, and the reserved Product `commerce` is not selected even if Jira offers the option. A dated history note, or 제안 in a heading alone, does not cancel the §8.3 Task and §8.3-X Bug checks. Neither do keys that track review, approval, or implementation progress (such as `implementation_status`). §8.3 Task has no effect key of its own, so its evidence is the Portfolio date above.
- **Single-merge contracts (Portfolio Governance §11.2):** a rule marked `effective_basis: main_merge` is in force only when everything §11.2 requires was confirmed from GitHub and `main`: its allowed and excluded scope, conditions, check items, and start point (contract PRs opened after record PR #199 was merged). Read §11.2 itself for the list. Being on `main`, or a past document date, is not enough. If any item is unconfirmed, keep the earlier rule and report it.
- **Trust assumption:** the Core trusts the runtime's mapping of `main` state. It does not read docs repos itself. A forged or stale `status` is outside this gate and must be caught by the trusted adapter.
- **Source reference (required):** `effective.source_ref` = `{docs_main_sha, path}`. Missing or malformed values block. The `effective` block sits inside `task_83`, so the Preview hash covers it: a changed source reference invalidates the approval.
- **Live metadata, checked at begin and again right before Create:** Product `customfield_10108` and Component `customfield_10109` are required, option-typed, have no declared default, and their selected `id`/`value` must appear in `allowedValues`. Concern `customfield_10110` is optional, has no declared default, and holds 0–3 distinct options. Legacy `customfield_10042`–`10044` must not be required and must be shown to have no default. Any other required field passes only when `hasDefaultValue` is `true`; nothing is guessed. Fields whose default is unknown follow the next item. Assignee, Priority, and Labels that are not on the live Create screen are listed in the Preview as `fields_not_on_create_screen` and omitted from the request; the Assignee stays in the Description only.
- **Unknown default (RPL-569):** the Atlassian field lookup may return no `hasDefaultValue` or `defaultValue` at all. Leave both keys out; never write a guessed `true` or `false`. Each such required field, and Concern, is listed in the Preview as `default_unknown_fields` and is covered by the approval hash.

  | Field | When the default is unknown |
  |---|---|
  | Summary, Project, Issue Type, Product, Component | Proceed: the approved value is sent and checked after Create |
  | Concern | Proceed: chosen options are sent; with none chosen, a value found on read-back is quarantined |
  | Assignee field `customfield_10045` | Needs `task_83.assignee_account_id`, a looked-up Jira account ID, never derived from a name. It is sent as `[{id}]` and compared on read-back. Without it: blocked before Search |
  | `reporter` | Needs `task_83.reporter_account_id`, the looked-up login account ID (Claude adapter: `atlassianUserInfo`), never guessed. It is not sent; the Preview says Jira fills it from the login account, and read-back must return the same account. Without it: blocked before Search |
  | Legacy `customfield_10042`–`10044`, any other required field | Blocked before Search |

  A malformed or contradictory default (`"true"`, `null`, `false` with a value) is not "unknown". On any required field, including the ones sent directly, it blocks before Search.
- **Authority and freshness:** the approval must be a registered request or an approved standing scope. Metadata older than 60 minutes, or with `can_create` not `true`, blocks.
- **Flow:** duplicate Search and reuse as in E. One explicit `preview_id` approval; the Preview hash includes `task_83`. Standing scope (see above) may skip this approval. The `request_id` is reserved in a durable ledger before Create. A reused `request_id` blocks without calling Create.
- **Create:** exactly once. Product, Component, and Concern go only in `fields`, never in Description. No pass-through of arbitrary custom fields. The 14-field Ticket Contract is kept in Description.
- **Read back:** GET the returned key and confirm Issue Type 10010, the saved option IDs, and the assignee account and reporter when the read request lists them. On any mismatch, absence, or unclear result: `possibly_applied`, quarantine, no automatic retry, no regeneration, no Legacy fallback.
  - **Read request:** ask `getJiraIssue` for `issuetype`, `customfield_10108`, `customfield_10109`, `customfield_10110`, `customfield_10045`, and `reporter` explicitly in `fields`, with `view: "full"`: the default compact view drops `issuetype` and `reporter` even when they are listed in `fields` (observed 2026-12-23, RPL-635).
  - **Mapping to `read_result`:** `issuetype.id` becomes `issue_type_id`. Find each `fields.customFields` entry by `id`, never by name, and copy its `value` to `fields.<id>`. Copy `reporter.accountId` as is.
  - **Empty Concern:** an entry without `value` (`{"id":"customfield_10110"}`, observed in RPL-608) means none chosen: pass `null`. If the entry itself is absent, leave the key out. That is not verifiable and is quarantined; never turn it into `null` or success.

  ```text
  getJiraIssue: key RPL-901, issuetype {"id":"10010"}, reporter {"accountId":"000000:example-reporter-1"},
    customFields [{"id":"customfield_10108","value":{"id":"10001"}}, {"id":"customfield_10109","value":{"id":"10101"}},
      {"id":"customfield_10045","value":[{"accountId":"000000:example-assignee-1"}]}, {"id":"customfield_10110"}]
  read_result: {"tool_call_count":1,"key":"RPL-901","issue_type_id":"10010","fields":{
    "customfield_10108":{"id":"10001"},"customfield_10109":{"id":"10101"},"customfield_10110":null,
    "customfield_10045":[{"accountId":"000000:example-assignee-1"}],"reporter":{"accountId":"000000:example-reporter-1"}}}
  ```
- **Request ID:** derive `request_id` deterministically from the registration request. A retry reuses the same ID and must never generate a new one. A new ID on retry would bypass the duplicate reservation.
- **Ledger limit (RPL-213, V0.1 same-host scope):** supported only when the Preview approval and the Create run on the same host.
  - The request-ID reservation ledger is local to one host (`OH_MY_AI_JIRA_TASK83_LEDGER_DIR`, default under the user state directory).
  - After a restart on the same host, reusing the same Preview stays blocked.
  - Using the same Preview from a different host is unsupported.
  - Residual risk: if two hosts create from the same Preview at nearly the same time, both duplicate Searches can report "none" and two duplicate Issues can result.
  - The pre-Create Jira duplicate Search is kept, but it is not an atomic duplicate guard (원자적 중복 방지가 아니다).
  - If a Search result is ambiguous, re-run the Search without an automatic retry.
  - Distributed ledger, DB, or locking is out of scope for V0.1.
- **Metadata verification limit:** offline tests use fixture metadata. The live Create Metadata lookup is not exercised here. The runtime adapter must supply real metadata.
- Other Issue Types, Migration issues, and high-risk work keep their existing contracts. This path needs no external Intent/Origin ledger and no time-limited Activation.
- **Bundle (RPL-286) excludes §8.3:** a bundle child carrying `metadata.task_83` is rejected before Search, Preview, and Create. It is never sent down the Legacy Create path. Create such requests as single items.

## E.3 §8.3-X 버그 경로 (RPL-225)

Applies to RPL Bug (`issuetype` 10012) only. Everything in E.2 applies unless this section says otherwise. Missing or unverifiable input blocks before Search (Create 0). Sub-task stays blocked.

- **Effective evidence (`task_83.effective`):** read it now from the `main` branch of the docs repo and from the GitHub record PR. Never copy the example values, and never reuse Task evidence. Both times must have passed: `effective_from` and the record PR `merged_at`. Evidence older than 60 minutes blocks, so a later `suspended` is noticed.

  | Key | Source |
  |---|---|
  | `issue_type` | Always `"Bug"` |
  | `status`, `effective_from`, `extension_types`, `activation_record_pr` | Frontmatter `extension_status`, `extension_effective_from`, `extension_types`, `extension_activation_record_pr`, copied as is |
  | `record_pr` | `{number, base, merged, merged_at, merge_commit_sha}` of that PR from the GitHub API (`base` is the base branch name) |
  | `source_ref` | `{docs_main_sha, path}`: full 40-character `main` SHA that was read, and `docs/governance/jira-field-taxonomy.md` |
  | `observed_at` | Time of this lookup |

- **Body (`metadata.bug_report`):** `current_behavior`, `expected_behavior`, `reproduction`. Placeholders such as `TBD` or `확인 필요` count as empty. If the bug is not always reproducible, write the observed conditions and say so. Ask the user for what is missing.
- **Start date `customfield_10015` (`task_83.start_date`):** when the user gave a date, pass `{value: "YYYY-MM-DD", basis: "user_specified"}`. Otherwise omit it: the tool uses the Korean date on which this `request_id` was first submitted and records it, so a retry after midnight keeps the first date. It is the intake date, not the date the bug appeared.
- **Assignee:** `assignee_account_id`, `assignee_basis: "user_specified"`, and `assignee_lookup: {source: "live_jira_user_lookup", account_ids: [...]}` with every account the lookup returned. Zero or several matches block. No current policy names an assignee, so only a user-specified person is accepted. Do not fill in the login account, Reporter, a recent Assignee, or the parent's Assignee.
- **Reporter:** always look up the login account and pass `reporter_account_id`. It is not sent; read-back must return the same account.
- **Security bugs:** do not put attack steps, affected paths, or secrets in the ticket, PR, commit, or report. When the ticket's visibility is unknown, treat it as public. If the three body items cannot be written without those details, do not create; ask the Owner for a private place. The code cannot detect this.
- **Read back:** compare Issue Type 10012, start date, Assignee, Reporter, Product, Component, and Concern. Request `customfield_10015` as well and copy its `value` to `fields.customfield_10015`. A mismatch or a missing field stays `possibly_applied`; never create again.
- **Limits:** the code checks the form and consistency of the evidence, not whether the runtime really looked it up or the user really said it. The first-request date lives in the same host-local ledger as the request ID (E.2 Ledger limit).

## 묶음 생성 (Bundle Create, RPL-286)

여러 티켓을 만들 때는 Jira를 직접 호출하지 말고 단건 프로토콜을 확장한 묶음 경로를 쓴다.
단건 경로와 G3 Target 경로는 그대로이며(기본값 레거시), 묶음은 Target Create를 지원하지 않는다.

```text
bundle_start -> jira.bundle_search_required (묶음 전체 검색 1회)
bundle_search_result -> bundle_preview_required (자식별 유형·Summary·Parent·필수 필드·중복 verdict)
bundle_approval -> jira.create_required (자식 1건씩 순차, bundle_index 포함)
bundle_create_result -> 다음 create_required 또는 종료 보고
```

- 필수 필드(Product·Repository·Area·Assignee·Priority 등)와 Contract 14필드, 하위 작업의 Parent는 Preview 전에 확인한다. 하나라도 비면 검색·Create 전에 중단(Create 0)한다.
- 자식별 중복 verdict가 exact(Parent 일치)면 재사용, similar·unclear·failed면 사람 판단 필요로 그 자식만 Create 0이다. 나머지만 Create한다.
- 묶음 `preview_id`는 정규화한 묶음 전체(자식별 Preview + verdict)의 SHA-256이다. 자식 하나라도 바뀌면 승인이 무효이고, 한 번 쓴 Preview는 재적재해도 다시 승인할 수 없다.
- 첫 실패에서 멈춘다. 결과는 `created`(Key 목록), `failed`(호출 전 거부, 변경 0), `possibly_applied`(모호, 자동 재시도 금지), `not_attempted`, `skipped`로 나눠 보고한다. 다음 실행은 중복 검색부터 시작한다.
- 남은 일: 자식별 병렬 생성, 실패 뒤 계속 진행 정책, Target Create 묶음은 후속이다.

## E.3 Web 커넥터 전용 대체 경로 (RPL-118)

Node·Shell을 실행할 수 없는 Runtime(ChatGPT Web, Claude Web)에서만 쓴다. 진입 근거와 단계는 `references/web-connector-variant.md`를 따른다.
Node·Shell 실행이 가능한 Runtime에서는 쓰지 않고 로컬 경로(`oh-my-ai jira-ticket --json`)를 쓴다.
RPL 단건 생성만 허용한다. 묶음 생성, G3 Target Create, §8.3 Task 경로, 하위 작업 생성은 금지한다.
허용 Issue Type은 Task, Feature, Story, Bug, Research, Tech Debt다. Epic은 이 경로에서 금지이며 BLOCKED로 보고한다.
결과는 `NOT_RUN`·`UNVERIFIED`로 표기하고 PASS·DONE으로 쓰지 않는다.

## F. Result verification

Accept success only when the returned Create result—not a local guess—contains
an Issue Key and URL, Project `RPL`, the requested Summary, and evidence that
it is a Create result rather than a search hit. The Key must match
`^RPL-[1-9][0-9]*$`; its prefix must be `RPL`; the URL must be a
`/browse/<returned-key>` URL on the Jira Site Origin verified by the Runtime
Adapter. Also report the normalized Tool Call Count. A partial Key or URL is
preserved as Evidence but remains `possibly_applied / not_verifiable`.
A matching URL is not enough: when `jira_site_origin_source` is not `mcp_resource`
(RPL-568), the result stays `possibly_applied / not_verifiable` while the Key and URL
are kept as Evidence. A hand-entered Site Origin is never verification evidence.

After Create, re-read the issue and confirm that its parent and links equal the
approved Preview. Add links after Create, once each. A mismatch or failed link is
reported, never auto-corrected or retried blindly, and never triggers a second Create.

## F.1 Execution handoff after verified Create (RPL-225)

Runs only after section F accepts the returned Issue Key and URL. It applies only to a
ticket created through a jira-ticket Preview approval (`preview_id`) that read-back confirmed:
예외 대상은 jira-ticket Preview 승인으로 생성·read-back 확인된 티켓이다.
Never run it for `possibly_applied`, `not_verifiable`, or a Create 0 stop.

1. Report the verified Issue Key and URL first.
2. Decide execution authority from existing approval only. This step creates no
   new approval. Connect to `dev-main-flow` only when all four connection
   conditions hold (the same wording is in `instructions/execution-policy.md`
   "Jira 티켓 생성 계약", `docs/harness/communication-spec.md` 6.2.1 and 1.3):
   - parent: the approved Preview's parent key equals the Primary Jira of the
     currently delegated Objective;
   - Owner 원문: the Owner's original approval text for that Objective includes
     this kind of child work;
   - Repo: the ticket's Repo equals the Repo of that Objective;
   - Writer: the Writer that will do the work equals the Writer of that Objective.
   When connecting, the report gives one Owner 원문 인용 line with its source (Jira 코멘트 ID 또는 대화 위치). If it cannot be quoted, report 확인 못 함 and ask 1회 묻는다.
   A fixed Gate still stops the flow (protected paths, product security/permission/
   auth, PROD, secrets, main promotion, required checks or protection weakening).
3. If all four hold, hand off to `dev-main-flow` and ask no separate start question.
   The work item stays the delegated parent Primary: 작업 대상은 위임된 parent Primary 그대로다.
   The new ticket is a tracking reference only; the Writer's Jira writes, branch,
   and PR key stay on the parent Primary (Foundation harness-foundation-docs docs/governance/ai-session-governance.md §3, §4.1: one Writer session,
   one Primary Jira issue). A separate run whose Primary is the new ticket is a new Writer
   assignment (새 Writer 배정, work-assignment); one Writer session never changes Primary.
   If 기존 Owner 승인 원문이 그 하위 작업을 포함하면, assign and proceed without a new Owner
   approval or start question, and keep the Owner 원문 인용 1줄과 출처(Jira 코멘트 ID 또는 대화 위치)
   as evidence. If it is not included, or cannot be quoted (포함하지 않거나 인용할 수 없으면 새 Owner 승인),
   ask for new Owner approval once.
   One child work item is one PR (하위 작업 1개는 PR 1개다). This separate run is independent of
   the Writer-same condition, which applies only to linking to the parent Primary.
   Claude continues with `/dev-main-flow`. Codex has `allow_implicit_invocation: false`,
   so propose one explicit dev-main-flow invocation and wait.
4. If any condition cannot be confirmed or the Owner 원문 cannot be quoted (확인 또는 인용 불가), do not connect. Report the ticket and ask
   1회 묻는다 whether to start, for that Key.
   The CLI's `allowed_next_step` ("Report the verified Jira Issue and stop") is the
   CLI의 stop 안내는 F.1 판정 전 단계의 안내이며, 네 조건 판정 후에만 연결한다.
5. The handoff does not widen authority. Creation approval is not implementation
   approval. The ticket approves no integration step, no Jira status transition,
   and no protected-path change. Approval level limits and the Owner Gate still apply.

## G. Ambiguous result and idempotency

Timeout, connection reset, missing response, a success message without Key,
partial response, wrong Project, or mismatched Summary is never retried
automatically:

```text
Mutation Status: Possibly Applied
Result: Not Verifiable
Automatic Retry: false
Next Action: 동일 조건으로 Jira 재검색
```

The next run starts from Duplicate Search. If it finds the Issue, reuse it; if
search remains unclear, stop for human judgment. Never issue a compensating
Create or automatic rollback.

## Output boundary

Report only observed evidence: Capability Gate, Search Attempted/Search Result,
Duplicate Status, Approval Status, Create Attempted/Create Call Count, Mutation
Status, Actual Issue Key/URL, Verification Status, Execution Handoff (dev-main-flow
connected, waiting for implementation approval, or not connected, with reason), and
Allowed Next Step. Do
not claim a Jira mutation, Issue Key, URL, comment, transition, branch, code,
commit, push, PR, or merge without returned evidence.
