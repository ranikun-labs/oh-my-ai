# Agent Manifest & Dispatch Evidence Contract (RPL-116)

> **Status:** Draft PR candidate, **standalone guard only**. Not wired to a Codex/Claude agent-spawn API, not installed, not a proven Runtime E2E. Private model policy and credentials stay outside this public repository.

## Problem and boundary

A parent Writer's requested model, reasoning effort, or Fast mode must not silently carry into an independent Reviewer. Free-text prompt instructions are not reliable proof of effective runtime settings. New, temporary, and research agents require the same explicit manifest preflight. This public module supplies deterministic checks; **the caller/adapter must enforce them at every actual dispatch boundary**.

- `scripts/lib/agent-manifest-guard.mjs`: pure `validateAgentManifest`, `preflightDispatch`, `verifyDispatchEvidence`.
- `scripts/validate-agent-manifest.mjs`: JSON **shape-only** CLI. Exit 0 means a well-formed manifest, **not approved/supported/dispatched**.
- `scripts/test-agent-manifest-fixtures.mjs`: 67 synthetic `FX-AGM-*` cases (RPL-482 research authority: 070 and 087 allowed, 071–095 denials). Positive callback stubs are **not real runtime attestations**.
- `make test-agent-manifest-fixtures`: run just these fixtures. Existing `FX-CAP-*` checks cover **static** runtime declarations and are intentionally separate.
- Optional model-policy gate: `preflightDispatch(manifest, capability, { modelPolicy, modelPolicyEnv, requireModelPolicy, runtimeModelCapabilities })`. Inactive by default. `modelPolicy` takes a policy object the trusted caller already loaded. `modelPolicyEnv` makes the guard read only the execution location via `loadExecutionPolicy` (drafts blocked as `POLICY_NOT_APPROVED`). No separate loader exists. The gate applies to writer, reviewer, and research manifests. Coordinator is blocked before this gate. A model-policy pass (including `roles.research`) never grants dispatch by itself; research also needs the RPL-482 authority conditions. Details in `docs/contracts/model-policy.md`.
- `compareEffective({ requested, effective })`: MATCH / MISMATCH / UNKNOWN for model, effort, mode. UNKNOWN is reported as `UNVERIFIED_CONFIG`, never as a match.

## Manifest input (public generic role contract)

```json
{
  "agent_id": "writer-a",
  "role": "writer",
  "task": "Implement the approved bounded change",
  "permissions": "scoped-write",
  "requested": { "model": "example-model", "reasoning": "high", "fast": true },
  "runtime": { "id": "example-runtime" },
  "authorization": {
    "status": "approved",
    "scope": "approved bounded change",
    "evidence_ref": "owner-approved-scope-reference"
  },
  "target": {
    "repo": "example/example-repository",
    "branch": "feature/approved-scope",
    "primary_jira": "EXAMPLE-123"
  }
}
```

A research manifest (RPL-482 Role Target/Authority contract) is allowed only when all of these hold. Any miss returns `CAPABILITY_BLOCKED` with the unmet reasons:

- `permissions` is `read-only`, and `authorization.scope` is exactly `read-only`.
- `authorization.evidence_ref` is the Owner-approved Jira key of the dispatch order (`RPL-<number>`). The field name stays `evidence_ref` (existing contract field), not `ref`.
- `target` has `repo` (`owner/name`) and `read_paths` (non-empty list of relative paths, no absolute path, no `..` segment). No `branch` or `primary_jira` is needed, because a read-only agent does not write to a branch.
- `agent_definition` names a `research-*` agent. Its `.claude/agents/<name>.md` frontmatter is parsed strictly and fails closed: only the keys `name`, `description`, `model`, `effort`, `tools`, `disallowedTools`, `color` are allowed; each key appears once; `tools` is a single line whose list is non-empty and only `Read`, `Grep`, `Glob`, `WebSearch`, `WebFetch`. An indented continuation line, a duplicate key, an unknown key (for example `hooks`, `mcpServers`, `permissionMode`), a missing file, or malformed frontmatter blocks.
- `target.repo`, `target.read_paths` entries, `agent_definition`, and `evidence_ref` must be strings. Arrays or other types are rejected, not coerced.
- Check scope: the definition checked is the oh-my-ai canonical definition. Whether the runtime resolves a spawned agent to that same file is confirmed in Slice 4.
- A model-policy source is supplied (`modelPolicy`, `modelPolicyEnv`, or `requireModelPolicy: true`). This is stricter than the three Owner conditions: research never gets a model permission without a policy check (fail-closed).

Shape errors still come first: an empty or missing `authorization.scope` fails `validateAgentManifest` with `F4_PROMPT_INVALID`, before the research gate runs. Coordinator stays `CAPABILITY_BLOCKED` regardless of inputs.

Runtime enforcement of the read-only tool list (the adapter must actually restrict tools at spawn) is Slice 4 and is NOT_IMPLEMENTED here. The guard only checks the declared definition.

A Reviewer needs `read-only` permission, fixed 40-hex `target.base_sha` and `target.head_sha`, and a distinct `reviewing_agent_id` (Writer being reviewed). The reviewed Base/HEAD must be inside the runtime-verified attestation; caller-supplied `observation.reviewed` is not trusted. The requester must provide an actual valid model/reasoning/Fast setting; public source **must not** hard-code a particular person's preferred model. A text `authorization.evidence_ref` or `authorization.status=approved` is only a claim: the caller must check its authority against the real permission system before dispatch.

Writer manifests require `target.repo`, `target.branch`, and `target.primary_jira`. The current requested reasoning allowlist is `low`, `medium`, `high`, and `max`; `xhigh` and `ultra` are rejected until runtime-specific semantics are defined, with no automatic mapping.

## Fail-closed outcomes

| Code | Meaning |
| --- | --- |
| `F4_PROMPT_INVALID` | Required Agent Manifest field, role, permission, or fixed HEAD is missing/invalid |
| `APPROVAL_BLOCKED` | Manifest lacks approved scope claim |
| `CAPABILITY_BLOCKED` | Verified runtime model/reasoning/Fast override or reviewer isolation support unavailable, or the coordinator Target and Authority contract is unapproved, or a research authority condition is unmet (scope, Jira ref, target, read-only definition, model policy) |
| `READY_TO_DISPATCH` | Eligible for an adapter to **attempt** dispatch, not an agent-creation or settings proof |
| `NOT_RUN`, `ROUTING_UNVERIFIED` | No actual dispatch or trusted attestation |
| `SETTING_MISMATCH` | Effective model/reasoning/Fast differs from requested; no silent fallback |
| `REVIEW_UNVERIFIED` | Reviewer independent context or fixed Base/HEAD cannot be established |
| `SETTINGS_VERIFIED` | Only possible with an **actually trusted adapter**; still `review_acceptance=NOT_EVALUATED` |

## Current evidence and remaining gate

Run `make test-agent-manifest-fixtures` and `node --check` for the 3 script files. These tests use synthetic adapter capability objects and an intentionally fake positive verifier; **67/67 fixtures do not prove real Codex/ChatGPT setting control**.

`preflightDispatch` returns `CAPABILITY_BLOCKED` for coordinator in every case. For research it returns READY only when the authority conditions above hold (RPL-482, Owner decision 2026-12-17). The model policy's `roles.research` still grants only a model/effort/mode selection. It never grants dispatch alone: research also needs the scope, ref, target, and definition checks. Coordinator's target/authority contract is still unapproved and remains blocked.

The repository's current V1 CLI/work-start flow does **not** itself spawn independent subagents. **Dispatch integration remains NOT_IMPLEMENTED** until a real controllable/verifiable Runtime Adapter entry point exists and the Guard is invoked before *every* agent creation path. Unknown effective model/reasoning/Fast or unsupported reviewer isolation => **do not auto-dispatch the Reviewer**; hand off fixed Base/HEAD to a separately controlled, verified Standard session. Actual Writer→Reviewer E2E and independent PR review are **NOT_RUN** for this Draft.

No automatic Jira status transition, Git Merge, global installation, private configuration publication, or production change is authorized by this document.
