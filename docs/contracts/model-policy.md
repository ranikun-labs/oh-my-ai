# Model Policy Contract

> **Status:** Draft, library + standalone CLI only. Not wired into a dispatch runtime, not an orchestrator, no server, DB, AI selector, GUI or cost engine. The actual policy values are private and never live in this public repository.

## Problem and boundary

Model, effort, and mode choices must be changeable by the Owner without editing public skills. Public source carries **no model names and no personal preferences**. The Owner keeps a private, approved policy file. This module validates it, decides ALLOW or DENY for one requested selection, picks a role default deterministically, and manages the active file through diff / apply / rollback.

- `scripts/lib/model-policy.mjs`: `validateModelPolicy`, `resolveModelSelection`, `selectDefault`, `resolveDefaultSelection`, `loadExecutionPolicy`, `describeActivePolicy`, `readPolicyFile`, `diffPolicies`, `applyPolicy`, `rollbackPolicy`.
- `scripts/model-policy.mjs`: `status | validate | check | default | diff | apply | rollback` CLI (also `ohmyai models <command>`).
- `scripts/lib/agent-manifest-guard.mjs`: optional gate in `preflightDispatch`, and `compareEffective`. For research the gate is mandatory (RPL-482) and runs after the read-only authority conditions in `agent-manifest-guard.md`. A policy pass alone never dispatches research.
- Not in scope: evaluation data loading, runtime queries, automatic fallback, cost enforcement, dispatch, AI-based selection.

## Evaluation is not the active policy

Two things are kept apart on purpose:

| | Evaluation | Active policy |
| --- | --- | --- |
| What | Measurements of candidate models (quality, cost, speed on real work). | The approved permission file the resolver reads. |
| Where | Outside the policy file. The policy only carries an opaque `evaluation_ref`. | `model-policy.json` in the execution location. |
| Who reads it | Owner and humans comparing candidates. | `resolveModelSelection`, `selectDefault`, the guard. |
| Effect on a decision | None. `evaluation_ref` never changes a decision (FX-MP-010). | Full. Only `status: ACTIVE` can execute. |

A good evaluation result does not by itself allow anything. Only an approved, applied policy version does.

## Policy file location

Two lookups, chosen by purpose:

| Purpose | Path used |
| --- | --- |
| `validate`, `diff`, `check` (dry) | `OH_MY_AI_MODEL_POLICY` if set, else the default location. Dry only. |
| Execution (guard via `modelPolicyEnv` or `loadExecutionPolicy`), `status`, `default`, `apply`, `rollback` | The **default location** `${XDG_CONFIG_HOME}/oh-my-ai/model-policy.json` when `XDG_CONFIG_HOME` is an absolute path, else `~/.config/oh-my-ai/model-policy.json`. The override is honored **only** if that default file is a valid `status: ACTIVE` policy that sets `"allow_path_override": true` (the same opt-in idea as the git-identity approach; that reference is not in this repository, so the rule is implemented as written here). |

Consequence: pointing `OH_MY_AI_MODEL_POLICY` at a draft cannot unlock execution. Pointing it at an ACTIVE file also does nothing unless the default active file opts in (FX-MP-017, FX-MP-018).

**`via` label.** Every location-aware output (`status`, `check`, guard loader) reports where the file came from:

| `via` | Meaning |
| --- | --- |
| `default` | `$HOME/.config/oh-my-ai/model-policy.json` (or an XDG value equal to `$HOME/.config`). |
| `xdg` | `XDG_CONFIG_HOME` is absolute and moves the location away from `$HOME/.config`. |
| `override` | `OH_MY_AI_MODEL_POLICY` (dry paths only, or execution after the opt-in above). |

A **relative** `XDG_CONFIG_HOME` is ignored (it would resolve against the caller's cwd) and the default `$HOME/.config` is used (FX-MP-028).

**Trust assumption.** Whoever controls the process environment controls the policy location: setting `XDG_CONFIG_HOME` or `OH_MY_AI_MODEL_POLICY` (with the opt-in) can redirect execution. Env write access is therefore policy authority. The `via` label makes a redirect visible in output; it does not prevent one.

**Dry results are never execution approval.** `check` is always a dry resolve. When the dry path comes from `OH_MY_AI_MODEL_POLICY`, its output carries `"via": "override"` and `"dry_run": true`, and `policy_path` names the file read. An agent-written ACTIVE file at that path can produce `ALLOW` in `check`, but `status` and the guard still read only the execution location (FX-MP-026). Only the guard's execution path (`loadExecutionPolicy` / `modelPolicyEnv`) gates a dispatch.

The file may be a symlink, for example into `profiles/local/` (gitignored). Apply and rollback write through the resolved target so the symlink survives. Archived copies (`model-policy.<version>.json`) sit next to the resolved active file.

## Schema (schema_version 1)

Top-level keys are strict: unknown keys are `POLICY_INVALID`.

| Key | Required | Meaning |
| --- | --- | --- |
| `schema_version` | yes | Must be `1`. |
| `policy_version` | yes | `[A-Za-z0-9._-]+`. Identifies this version. |
| `previous_version` | yes | `null`, or the `policy_version` of the archived copy used by rollback and apply. Must differ from `policy_version`. |
| `status` | yes | `ACTIVE`, or any value starting with `DRAFT`. Only `ACTIVE` can execute. |
| `approved_by` | ACTIVE: yes | Owner identity string. For `DRAFT*` it must be absent or null. |
| `approved_at` | ACTIVE: yes | ISO-8601 timestamp. For `DRAFT*` it must be absent or null. |
| `allow_path_override` | no | Boolean, default `false`. Lets `OH_MY_AI_MODEL_POLICY` be used for execution (see above). |
| `models` | yes | Array of model entries (below). Unlisted models are disabled. |
| `roles` | yes | Object: role name -> `{ "allowed": [tuple...], "default": [rule...] }`. Missing role = nothing allowed, no default. |
| `cost_limits` | no | Free-form object: task type -> `{ ..., requires_approval: bool }`. **Advisory, not enforced** (see below). |
| `substitutions` | no | Array of `{from, to}` tuple pairs. The only permitted fallbacks. |
| `temporary_overrides` | no | Array of time-boxed role defaults. See "Temporary overrides". |
| `evaluation_ref` | no | `null` or an opaque string pointing at evaluation data. Never loaded, never read by the resolver. |

The former top-level `default` key is removed. Role defaults now live in `roles[role].default`.

### Model entry

```json
{
  "provider": "example",
  "family": "example-family",
  "version": "2",
  "id": "example-large",
  "enabled": true,
  "efforts": { "low": true, "medium": true, "high": true, "xhigh": false, "max": false },
  "modes": { "standard": true, "fast": false }
}
```

- `provider`, `family`, `version`, `id` (exact model ID) are required non-empty strings. `provider` + `id` must be unique.
- `enabled`: boolean, required. Off means every selection for this model is denied.
- `efforts`: only `low | medium | high | xhigh | max`. **Default OFF**: an unlisted level is OFF, so `xhigh` is representable but off unless listed `true`.
- `modes`: only `standard | fast`. Independent switches: fast ON does not imply standard ON or the reverse.

### Role entry and defaults

```json
"roles": {
  "writer": {
    "allowed": [ { "provider": "example", "model": "example-small", "effort": "high", "mode": "standard" } ],
    "default": [
      { "runtime": "example-runtime", "risk": "low", "provider": "example", "model": "example-small", "effort": "high", "mode": "standard" },
      { "runtime": "*", "risk": "*", "provider": "example", "model": "example-small", "effort": "high", "mode": "standard" }
    ]
  }
}
```

- `allowed`: the only tuples the role may use. Resolver checks membership.
- `default`: rules keyed by `runtime` (any string, or `*`) and `risk` (`low | medium | high | *`). Each `runtime|risk` pair is unique per role.
- Validation rejects a default that is not in `allowed`, or that points at an option that is OFF. A default must be executable under the policy itself.

Selection (`selectDefault({ policy, role, runtime, risk, now? })`, no AI call). An active temporary override is checked first (see "Temporary overrides"); otherwise:

1. The key must be a concrete runtime and `risk` in `low|medium|high`. Otherwise `NO_DEFAULT`.
2. Matching rules are those where `runtime` equals the key or is `*`, and `risk` equals the key or is `*`.
3. Most specific wins: an exact runtime outranks an exact risk (exact runtime + wildcard risk beats wildcard runtime + exact risk). Ties cannot occur because each slot is unique.
4. No match -> `NO_DEFAULT`. **Blocked, never a fallback** to another rule or model.
5. The result is only a candidate tuple. It still must pass `resolveModelSelection`, which adds the runtime-support check.

### Tuple

`{ "provider": "...", "model": "...", "effort": "low|medium|high|xhigh|max", "mode": "standard|fast" }`. The provider/model must exist in `models`.

## Temporary overrides

`temporary_overrides` (optional, RPL-142) changes a role default for a fixed period. When the period ends, the permanent default applies again by itself.

```json
"temporary_overrides": [
  { "id": "example-window-1", "role": "writer", "runtime": "example-runtime", "risk": "*",
    "provider": "example", "model": "example-large", "effort": "high", "mode": "fast",
    "starts_at": "2026-01-05T09:00:00+09:00", "ends_at": "2026-01-12T09:00:00+09:00",
    "reason": "short reason", "approval_ref": "EXAMPLE-123" }
]
```

- **Window.** `[starts_at, ends_at)`: the start instant is active, the end instant is already expired. The comparison happens at each selection, so expiry needs no write, reinstall or scheduler. It depends on the machine clock.
- **Effect.** An active entry that matches role, runtime and risk wins over `roles[role].default`. It changes a default only. It grants nothing: `allowed`, the ON/OFF switches and `resolveModelSelection` are unchanged, and the override tuple must already be allowed for the role.
- **Output.** `selectDefault` returns `applied_override: {id, starts_at, ends_at}` or `null`. When one applies, `reasons` names its id and end, so the MCP tool shows it without a schema change. An unusable `now` applies no override.

All keys are required and no other key is accepted. Any of these makes the whole policy `POLICY_INVALID`:

- a duplicate `id`, or an `id` outside `[A-Za-z0-9._-]+`; an empty `reason` or `approval_ref`;
- `role: reviewer` (review strength is never time-boxed), or a role that is not in `roles`;
- a missing `runtime` or `*`; a `risk` other than `low | medium | high | *`;
- a timestamp that is not a real ISO-8601 instant with `Z` or an explicit offset, or `starts_at >= ends_at`;
- a tuple that is unknown, not in `roles[role].allowed`, or OFF;
- two entries with the same role and runtime whose risks and windows both overlap (`*` overlaps every risk; back-to-back windows do not overlap);
- no permanent `roles[role].default` rule for a risk the entry covers, because there would be nothing to return to.

`diff` shows entries as `temporary_overrides[<id>]` `ADDED`/`REMOVED`/`CHANGED`. `status` lists them with `state` `scheduled`, `active` or `expired`; it leaves out `reason` and `approval_ref`, which stay in the private file.

**Rollout order.** A version of this module without the key rejects the file (unknown top-level key). Update the harness first, then approve a policy that uses the key.

## Validation and runtime support

`validateModelPolicy(policy, { runtimeCapabilities? })`.

- Without `runtimeCapabilities`: structural validation only (used by resolve and by drafts).
- With `runtimeCapabilities` (the `validate` CLI takes `--runtime-capabilities FILE`): any model that is enabled (or has any effort/mode ON) must be declared by the runtime, and every ON effort/mode must be declared. Otherwise `POLICY_INVALID`. This is the **validate-time** rule: the Owner cannot enable an option the runtime does not declare.

Runtime capability input is provider-keyed. A supplied `by_model` map is authoritative. A missing or malformed model entry is unsupported. Legacy policy consumers can use provider-level lists when the map is omitted. Cross-Runtime execution argument validation always requires explicit per-model evidence:

```json
{ "example": { "models": ["example-small", "example-large"], "efforts": ["low", "medium", "high", "max"], "modes": ["standard", "fast"],
               "by_model": { "example-small": { "efforts": ["low"], "modes": ["standard"] } } } }
```

## Decision codes

`resolveModelSelection({ policy, role, requested, runtimeCapabilities, substitute? })` returns `{status, code, reasons, ...}`. `status` is `ALLOW` or `DENY`. Checks run in this order and the first failure wins:

| Order | Code | Condition |
| --- | --- | --- |
| 1 | `POLICY_MISSING` | No policy object supplied. |
| 2 | `POLICY_INVALID` | Policy fails structural validation (reasons list every error). |
| 3 | `POLICY_NOT_APPROVED` | `status` is not `ACTIVE`. Drafts pass `validate`/`diff` but never execute. |
| 4 | `UNKNOWN_MODEL` | `provider/model` not listed. Unlisted = disabled. |
| 5 | `MODEL_DISABLED` | `enabled !== true`. |
| 6 | `EFFORT_DISABLED` | Requested effort is not `true` in `efforts`. |
| 7 | `MODE_DISABLED` | Requested mode is not `true` in `modes`. |
| 8 | `ROLE_NOT_ALLOWED` | The role's `allowed` list has no exact tuple match. |
| 9 | `RUNTIME_UNSUPPORTED` | Runtime capability missing, or it does not list the model/effort/mode (after `by_model` narrowing). **Fail-closed when `runtimeCapabilities` is absent.** No conversion to another effort or mode. |
| - | `SUBSTITUTION_NOT_APPROVED` | Only when `substitute` is passed and the exact (requested -> substitute) pair is not in `substitutions`. |

Policy permission (checks 1-8) and runtime capability (check 9) are separate inputs. Both must pass. Runtime capability describes what a provider or runtime can do. It is not a preference and it does not grant permission. A static registry declaration does not count as runtime proof, the same rule RPL-116 applies.

`selectDefault` returns `SELECTED` / `DEFAULT_SELECTED`, or `DENY` with `POLICY_MISSING`, `POLICY_INVALID`, `POLICY_NOT_APPROVED`, or `NO_DEFAULT`.

### No implicit fallback

Nothing is substituted automatically. A denied request stays denied. A substitute is evaluated only when the caller explicitly passes `substitute`, and then only if the exact pair is listed. The substitute is evaluated in full (every check above) and is never a shortcut around policy. A default cannot point at an OFF option, so disabling a model that a default uses makes the policy invalid until the default is moved in the same change.

### Evaluation reference

`evaluation_ref` has no effect on any decision. A test asserts that changing it leaves every decision identical.

### cost_limits: advisory, not enforced

`cost_limits` is documented metadata only. The resolver never reads it and never returns an approval from it (FX-MP-024). A **missing** cost limit is **not** unlimited approval. Any task that requires cost approval stays gated by the **existing Owner Gate**, outside this module. `describeActivePolicy` reports `advisory: ["cost_limits"]` so the status output says so.

## Owner change management (CLI)

| Command | Behavior |
| --- | --- |
| `status` | Shows the execution policy (path, via, status, approval fields, enabled models with family/version, roles). Output fields below. |
| `validate [FILE] [--runtime-capabilities F]` | Structural validation of FILE (or the dry path). Drafts are VALID. With F, enforces the runtime rule. |
| `check --role R --model M --effort E --mode X [--provider P] [--runtime-capabilities F]` | Dry resolve against the dry path. Drafts give `POLICY_NOT_APPROVED`. |
| `default --role R --runtime RT (--risk low\|medium\|high \| --grade low\|standard\|high\|gate\|expert) [--at ISO]` | What to request right now, from the execution location. See "What to request: `default`". |
| `diff CANDIDATE` | Reads the dry-path active file and reports changes: `ON`/`OFF` for model enablement, effort and mode flags; `ADDED`/`REMOVED`/`CHANGED` for allowed tuples, role defaults, substitutions, cost_limits, temporary overrides, and `review_grades` entries (`review_grades.<grade>[provider/model@effort]`). A removed reviewer shows as `REMOVED`, so weakening a gate list is visible. Works for drafts. |
| `apply CANDIDATE` | Only a candidate with `status: ACTIVE` and approval fields. Its `previous_version` must equal the current active `policy_version` (or be `null` if none). **Requires an interactive TTY on stdin**: otherwise `DENY APPLY_REQUIRES_TTY` before anything is read or written. The operator then types the candidate's `policy_version` to confirm (anything else: `DENY APPLY_NOT_CONFIRMED`, nothing written). Steps after confirmation: copy the current active to `model-policy.<active version>.json` (refused if that archive differs), then replace the active file atomically with mode `0600`. Manual only. |
| `trust-source --repo-url URL --branch B` | Registers the trusted policy source (`policy-source.json`). **TTY gate**: needs an interactive terminal; the operator types `<remote_url>@<branch>`. Refused on a conflict with the env source. See "Non-interactive approved install". |
| `trusted-source --policy-repo DIR [--field NAME]` | Checks the trusted source and that `origin` matches it, without fetching. Prints the branch with `--field branch`. |
| `install-approved --policy-repo DIR --file REL_PATH` | Non-interactive install of the approved file from the trusted branch's remote-tracking ref, only at the approved commit SHA. No TTY gate: every check must pass, or it is `DENY` with a specific code and nothing is written. No ref or remote flag exists. See "Non-interactive approved install". |
| `rollback` | Manual only. Swaps the active file with the archived copy named by `previous_version`; the copy must be ACTIVE. Refuses with no change if anything is missing or invalid. **Same TTY gate as `apply`**: non-TTY stdin gives `DENY ROLLBACK_REQUIRES_TTY` before anything is read or written. On a TTY the operator types the target (`previous_version`) to confirm; anything else gives `DENY ROLLBACK_NOT_CONFIRMED` and nothing is written. |

### What to request: `default`

Run this right before a delegation or a review, and pass the printed selection on unchanged:

```sh
ohmyai models default --role writer --runtime claude --risk medium
ohmyai models default --role reviewer --runtime codex --grade high
```

From a checkout without the installed command: `node scripts/model-policy.mjs default ...`.

- It reads the execution location, like `status`. `OH_MY_AI_MODEL_POLICY` alone does not redirect it.
- `--risk` uses `selectDefault`, including an active temporary override. `--grade` is only for `--role reviewer` and takes the first `review_grades` tuple of the runtime's provider (`claude` -> `anthropic`, `codex` -> `openai`) with mode `standard`; none gives `DENY NO_DEFAULT`. Exactly one of the two is required. `--grade` with another role is a usage error (exit 2).
- The pick then passes `resolveModelSelection` with the installed runtime capabilities. ALLOW exits 0, DENY exits 1 with the code. An invalid capabilities file gives `RUNTIME_CAPABILITIES_INVALID`.
- Output: `status`, `code`, `reasons`, `policy_version`, `role`, `runtime`, `risk` or `grade`, `requested` (`provider`, `model`, `family`, `version`, `effort`, `mode`), `effective`, `applied_override`, `evaluated_at`, and the approval fields of `status` (`installed_commit`, `installed_file`, `approved_sha`, `approval_drift`, `approval_warning`). The approval fields are information only and never change the selection.
- `effective` is always `UNKNOWN`: nothing has run yet. Report the real model only from runtime evidence.
- DENY never picks another model. `approved_substitutes` lists the exact `substitutions` pairs of the requested tuple that would be allowed for that role. They are candidates only; using one is a separate explicit decision.
- **No policy to follow.** With no installed policy (`POLICY_MISSING`), or a role the policy does not define (`NO_DEFAULT`, reason `role <name> is not defined in the policy`), work continues on the runtime default and the model is recorded as `UNKNOWN`. The command still exits 1. Paths that require a policy (guard, Codex runner) refuse as before. Any other DENY, including `NO_DEFAULT` with another reason, is not a licence to proceed: stop, report it, and substitute nothing.
- `--at ISO` evaluates another instant (offset required) and marks the output `dry_run: true`.

The resolver never reads evaluation data, and nothing calls `apply` or `rollback` automatically.

### `status` output

`describeActivePolicy()` returns the same object as `model-policy.mjs status` (JSON). Consumers read approval state from these fields and must not infer it:

| Field | Meaning |
| --- | --- |
| `status` | Validation / execution result, unchanged: `VALID`, `POLICY_NOT_APPROVED`, `POLICY_MISSING`, `POLICY_INVALID`. |
| `policy_status` | The file's own `status`: `ACTIVE`, or `DRAFT*`. Present when the file is readable and valid. |
| `approved_by` | Owner identity, **masked by default** as first character + `***` (e.g. `o***`). Full value only with `describeActivePolicy(env, { showApprover: true })` or `model-policy.mjs status --show-approver`. `null` when absent (always `null` for drafts). |
| `approved_at` | ISO-8601 approval timestamp from the file, or `null` when absent. |
| `installed_commit`, `installed_file` | Approved commit and repo file the installed policy came from, or `UNKNOWN`. See "Approved commit SHA". |
| `approved_sha` | The SHA the Owner approves in this environment, or `UNKNOWN` when missing or unusable. |
| `approval_drift` | `true` when both commits are known and differ, `false` when equal, `null` otherwise. `true` adds `approval_warning`. |

- `ACTIVE` file: `status: VALID`, `policy_status: ACTIVE`, `approved_by` masked (unless `--show-approver`), `approved_at` filled, plus the policy summary (`policy_version`, `enabled_models`, `roles`, ...).
- `DRAFT*` file: `status: POLICY_NOT_APPROVED`, `policy_status: DRAFT*`, both approval fields `null`. No policy body (models, roles, `evaluation_ref`) is printed.
- Missing or invalid file: the fields above are not added. Output is unchanged from before.
- No secret values are exposed. The output never includes the file's cost_limits contents, substitutions, or evaluation data beyond the existing summary.

## Rollback

1. The active file must validate and declare `previous_version` (not `null`).
2. `model-policy.<previous_version>.json` must exist, validate, be `ACTIVE`, and carry the matching `policy_version`.
3. The active version is archived to `model-policy.<active policy_version>.json`. If that file already exists with different content, rollback is refused.
4. The previous copy replaces the active file via temp file + rename, mode `0600`.
5. Before step 3 writes anything, the caller must pass the TTY gate (`ROLLBACK_REQUIRES_TTY`) and the operator must type the target version (`ROLLBACK_NOT_CONFIRMED` otherwise).

Any failed precondition leaves the active file unchanged.

## Non-interactive approved install (RPL-414)

Cloud sessions have no TTY and start from a fresh container, so `apply` cannot run there. `install-approved` installs the same kind of file without a prompt. It reads only from a **trusted policy source** that the Owner registered.

**Trusted policy source.** A source is `{remote_url, branch}`:
- `remote_url`: the normalized `host/owner/repo` (lowercase, no credentials, no query, no `.git`). Example: `example.invalid/owner/policy`.
- `branch`: the one remote branch that carries the approved file. Example: `dev`.

A source is registered in one of two ways. Both are checked, and they must agree if both exist:

| Where | How it is set | Who sets it |
| --- | --- | --- |
| `~/.config/oh-my-ai/policy-source.json` (same directory as `model-policy.json`, honors `XDG_CONFIG_HOME`) | `model-policy.mjs trust-source --repo-url URL --branch B`. Needs a TTY. The operator types `<remote_url>@<branch>` to confirm. Written atomically at mode `0600`. | Owner, on a local terminal |
| env `OH_MY_AI_POLICY_TRUSTED_SOURCE="host/owner/repo@branch"` | Set in the cloud environment's Owner-approved settings | Owner, in the environment settings |

Resolution rules:
- Both present and different: `DENY SOURCE_CONFLICT`. Nothing is installed or fetched.
- Only one present: that one is used (`source.kind` is `env` or `file`).
- Neither present: `DENY SOURCE_NOT_REGISTERED`.
- A malformed env value or an unreadable or invalid file: `DENY SOURCE_INVALID`.

There is no flag for a ref or a remote. `install-approved --approved-ref ...` is a usage error (exit 2). The ref is always `refs/remotes/origin/<trusted branch>`.

**What counts as approval:** the Owner approved the exact commit SHA (RPL-475), that commit is the tip of the remote-tracking ref, and the policy file is committed in it. A merge to the branch alone is not approval. Nothing else counts: not another remote branch (for example `origin/agent-feature`), not a local branch, not a tag, not a raw SHA, not a working-tree file, and not an untracked or ignored copy. `@{upstream}` and other ref expressions are refused by the flag removal.

**Checks (all must pass, in this order; the first failure wins):**

| Order | Code | Condition |
| --- | --- | --- |
| 1 | `SOURCE_NOT_REGISTERED` / `SOURCE_CONFLICT` / `SOURCE_INVALID` | The trusted source resolves (see rules above). |
| 2 | `INSTALL_SOURCE_INVALID` | `--policy-repo` is the root of a git repo; `remote.origin.url` normalizes to the trusted `remote_url` (any other origin is refused, and the setup script does not fetch in that case); the trusted branch exists as `refs/remotes/origin/<branch>`; `--file` is a clean relative path (no absolute path, no `..`, no empty segment). |
| 2a | `INSTALL_SHA_MISSING` / `INSTALL_SHA_MISMATCH` | The trusted tip is exactly the commit the Owner approved. See "Approved commit SHA". |
| 3 | `INSTALL_NOT_COMMITTED` | The file is not in that commit's tree as a regular blob (mode 100644/100755; a symlink or tree is `INSTALL_SOURCE_INVALID`). |
| 4 | `INSTALL_WORKTREE_MISMATCH` | The working-tree file is missing, a symlink, untracked or ignored (`ls-files --error-unmatch`), has staged or unstaged changes (`status` for that path), or its bytes differ from the approved blob. |
| 5 | `POLICY_INVALID` | The file fails the existing validator (for example ACTIVE without `approved_by`, or `approved_at` that does not parse). |
| 6 | `POLICY_NOT_APPROVED` | `status` is not `ACTIVE`. |
| 7 | `ALREADY_INSTALLED` (ALLOW) | The active file is already byte-identical to the approved file. This is a no-op, so repeated session starts are safe. |
| 8 | `POLICY_INVALID` | `previous_version` rule, same as `apply`: it must equal the active `policy_version`, and the same version with different content is refused. **Difference from `apply` (RPL-142):** when no active policy exists, a non-null `previous_version` is accepted, because a fresh container never had the earlier version. `apply` still requires `null` there. |
| 9 | `INSTALLED` (ALLOW) | The active version is archived to `model-policy.<previous>.json` (same as `apply`), then the file is replaced atomically at mode `0600`. |

After such a first install there is no archived copy, so `status` shows `previous_copy_available: false` and `rollback` is refused with `POLICY_MISSING`. To go back, approve a new policy version in the policy repo.

Steps 8 and 9 use the same write path as `apply` (`replaceActivePolicy` in `scripts/lib/model-policy.mjs`). The gate and the no-active rule in step 8 differ: `apply` requires a TTY and a typed confirmation; `install-approved` has no prompt.

**Output and source record:** the JSON result carries `source` with `remote` (always `origin`), `remote_url` (the normalized trusted slug, never a credentialed URL), `ref` (`refs/remotes/origin/<branch>`), `commit` (the full SHA of the approved commit), `file`, and `kind` (`env` or `file`). `approved_sha` and `approved_sha_via` (`env`, `file` or `both`) show the approval that was used. It also carries `approved_by` (the value declared in the file). Like `apply`, this is printed in the command result and is not stored in a separate audit file. The installed file itself is the approved blob.

### Approved commit SHA (RPL-475)

Developing a policy and putting it into effect are separate steps. A new commit on the trusted branch has no effect until the Owner approves its SHA.

- **Input, Owner configuration only:** env `OH_MY_AI_POLICY_APPROVED_SHA`, or the optional `approved_sha` in `policy-source.json`. In Cloud use the environment settings, because a file in a fresh container does not persist.
- It is never derived from the repo, a branch, a tag or the policy file. No code in this repository writes it. `trust-source` rewrites `policy-source.json` without it, so a changed source needs a new approval.
- `INSTALL_SHA_MISSING`: no value, or a value that is not a full 40- or 64-character hex SHA.
- `INSTALL_SHA_MISMATCH`: env and file disagree, or the trusted tip is not exactly the approved commit. There is no ancestor allowance and no warn-only mode. Any commit on the trusted branch moves the tip, including one that does not touch the policy.
- A refusal keeps the installed policy and capabilities byte-identical and writes no archive.
- `model-policy.mjs approved-commit --policy-repo DIR` runs checks 1, 2 and 2a without writing and prints the SHA.

**Owner step per policy release:** after the change is merged to the trusted branch, set the approved SHA to that commit in the Cloud environment settings. Until then a new container has no policy, so the guard denies execution (`POLICY_MISSING`).

**Name one policy file per release.** Approval binds the commit, not a file. If the approved commit carries several ACTIVE policy files, the file choice in "Cloud setup" decides which one is installed. In a release that supersedes a file, retire the older one (delete it or make it not `ACTIVE`), or name the file with `AI_INSTRUCTIONS_POLICY_FILE`. `installed_file` shows which one was used.

**Which sessions change.** New sessions pick the new version up. A running session keeps the environment it started with, so it keeps the policy it has. `status` tells them apart: `policy_version`, and `installed_commit`, the approved commit the installed policy came from. `installed_commit` is `UNKNOWN` when there is no record or when the active file changed by another path (`apply`, `rollback`, a manual edit). It is stored with the file path in `policy-install.json` next to the policy, for display only; no decision reads it.

**Exception: a skipped version.** An environment that already has a policy installs only the direct next version (`previous_version` rule). If it missed a release, every later one is refused with `POLICY_INVALID` and the old policy keeps answering. `status` and `default` then show `approval_drift: true` with a warning. Recover with a fresh container, which has no installed policy, or approve the intermediate release first and then the newest one. The rule is not relaxed and nothing is repaired automatically.

**Limit.** A process that can change the session's environment or write the config directory can also set this value. It stops an unapproved commit from being installed by the normal path; it is not a boundary against such a process.

**Trusted-source query.** `model-policy.mjs trusted-source --policy-repo DIR [--field branch]` runs checks 1 and 2 without fetching, and prints the branch on success. The setup script uses it so that the fetch uses the trusted branch and only after the origin check passes.

**Limits (not a security boundary):**
- A local user who can write the policy repo (including its remote-tracking refs and `origin` config), the environment, or `~/.config/oh-my-ai/` can forge the approval, for example by editing the config or moving a remote-tracking ref. The same applies to `apply`. Stopping this needs a control outside this code, such as signed commits, a protected remote read by the trusted checker, or a root-owned config.
- The check trusts the local clone's view of `refs/remotes/origin/<branch>`. `scripts/cloud-setup-model-policy.sh` fetches that ref first. If the fetch fails, it skips and leaves the active policy unchanged.
- **Cloud new-container only.** `scripts/cloud-setup-model-policy.sh` is meant for a cloud session that starts in a fresh container. Do not wire it to a local `SessionStart` hook; the hook in this repository starts it only in Cloud sessions. On a machine that stays up, a rollback can be undone by the next run: the install sees the newest approved file as missing from the active location and installs it again. Rollback on such a machine is only durable when the script is not run afterwards.
- `approved_by` remains a declaration. The code checks presence and format only.
- `apply` and `rollback` are unchanged and still need a TTY. `install-approved` is the only non-interactive write path. `trust-source` is TTY-gated like `apply`.

**Cloud setup:** `scripts/cloud-setup-model-policy.sh` (called by `make install-shared` in a Cloud session, and at every Cloud session start) does this, in order:

1. Find the policy repo. With `AI_INSTRUCTIONS_DIR` set, only that path. Otherwise the first git repository among the sibling `../ai-instructions`, `$CLAUDE_PROJECT_DIR/ai-instructions` and `/home/user/ai-instructions`. The found repo must still match the trusted source; a mismatch is refused and no other candidate is tried.
2. Run `trusted-source --field branch`, then `git fetch origin +refs/heads/<branch>:refs/remotes/origin/<branch>`.
3. Check with `approved-commit` that the fetched tip is exactly the approved SHA. If not, stop here with the code; no worktree is created.
4. Choose the policy file: `AI_INSTRUCTIONS_POLICY_FILE` if set, else `policy/model-policy.json` if the approved commit has it, else `policy/model-policy.v5.3.json`.
5. Create a temporary detached worktree of the approved commit with a unique name, and run `install-approved` against it. The worktree is removed on every exit, including a refused install (RPL-502).

The worktree exists because the user's checkout is often on another branch, where the approved file is missing or older; check 4 (`INSTALL_WORKTREE_MISMATCH`) then refused a valid approval. No check is relaxed: all of them run against the worktree. The user's checkout, branch and index are not touched, and local edits there have no effect on the install. Only a forced kill (`SIGKILL`) can leave the temporary worktree behind.

With no trusted source, or if the repo is missing, not a git repo, origin does not match, or the fetch fails, it prints `skip` and exits 0. A denied install also exits 0 with the reason printed, so session start never fails because of the policy. Fail-closed still holds: without an installed ACTIVE policy the guard denies execution (`POLICY_MISSING`).

**Every Cloud session start (RPL-502).** The container can be built before the private repo is reachable, so one attempt at build time is not enough. The SessionStart hook (Claude and Codex) starts the same script again through `scripts/lib/session-start-model-policy.mjs`.

- It runs only when `CLAUDE_CODE_REMOTE=true` and `OH_MY_AI_POLICY_TRUSTED_SOURCE` is set. It never runs on another machine.
- It is a detached background process. The hook does not wait for it, and a failure never affects the session. A policy that was not installed yet is therefore available a few seconds after the session starts; until then `default` and the guard deny with `POLICY_MISSING`.
- It installs only the approved SHA, by the rules above. A refusal keeps the installed policy.
- The result is appended to `${XDG_STATE_HOME:-~/.local/state}/oh-my-ai/model-policy-install.log` with the code, for example `INSTALL_SHA_MISSING` or `INSTALL_SHA_MISMATCH`. The approver is masked and no secret is written.
- Concurrent runs are safe: each has its own worktree, every file is replaced atomically, and all of them can install only the one approved commit.
- A `rollback` in a Cloud container lasts until the next session start while the environment still approves the newer commit. To go back for good, the Owner approves another commit.

Example registration (generic; use your own host, owner, repo and branch):

```sh
node scripts/model-policy.mjs trust-source --repo-url https://git.example.invalid/acme/policy.git --branch dev
# or, for a cloud environment, in the Owner-approved environment settings:
OH_MY_AI_POLICY_TRUSTED_SOURCE="git.example.invalid/acme/policy@dev"
OH_MY_AI_POLICY_APPROVED_SHA="<full commit SHA approved by the Owner>"
```

Tests: FX-MP-032 to FX-MP-053 and FX-MP-079 to FX-MP-094 in `scripts/test-model-policy.mjs` (fixture git repos in temp dirs; no real `$HOME` or XDG config). The origin URL in fixtures is a fake hosted URL rewritten to a local bare repo with `url.<path>.insteadOf`.

## Runtime capabilities source (RPL-395)

`check` and `status` need a runtime capability input (`runtimeCapabilities`, provider-keyed, see "Validation and runtime support"). Before this section, the CLI only received it from `--runtime-capabilities FILE`, so an ordinary `check` without that flag always denied with `RUNTIME_UNSUPPORTED`. This section defines the installed source for that input.

**Installed file.** `<config dir>/runtime-capabilities.json`, in the same directory as the active `model-policy.json` (`~/.config/oh-my-ai/`, honors `XDG_CONFIG_HOME`). The path is the execution location's directory, so it is the same place `install-approved` writes the policy to.

**Schema.** Provider-keyed. Each provider has `models`, `efforts`, `modes` (required) and an optional `by_model`. Example:

```json
{
  "anthropic": {
    "models": ["claude-opus-5-5", "claude-haiku-5-5"],
    "efforts": ["low", "medium", "high", "xhigh", "max"],
    "modes": ["standard", "fast"],
    "by_model": {
      "claude-opus-5-5": { "efforts": ["low", "medium"], "modes": ["standard"] },
      "claude-haiku-5-5": { "efforts": ["low", "medium", "high"], "modes": ["standard"] }
    }
  },
  "openai": { "models": [], "efforts": [], "modes": [] }
}
```

- `efforts` values come from `low/medium/high/xhigh/max`; `modes` values from `standard/fast`. Anything else is invalid.
- Every `by_model` key must also appear in `models`. A model with no `by_model` entry is treated as unsupported (fail-closed), same as the library rule above.
- **Installed file is strict (fail-closed).** The installed file (read by `check`/`status`) and the committed file (read by `install-approved`) must carry `by_model`, with an entry for every model listed in that provider's `models`. A missing `by_model`, or a listed model without an entry, is invalid: `RUNTIME_CAPABILITIES_INVALID`.
- **Explicit flag keeps the legacy rule.** `--runtime-capabilities FILE` (`check`, `validate`) is a tooling input, not the installed approval. It still accepts a provider-level entry without `by_model` (provider `efforts`/`modes` apply), as described in "Validation and runtime support".
- Unknown keys inside a provider entry are invalid.

**Where it comes from.** Only from the trusted policy source, as a file committed on the same approved commit as the policy. The default repo path is `policy/runtime-capabilities.json`. `install-approved --capabilities-file REL` overrides it. The same checks apply as for the policy: committed as a regular blob on `refs/remotes/origin/<branch>`, working copy byte-identical with no local change, clean relative path, no symlink. The policy and the capabilities are both read from one resolved commit SHA, never from two separate ref reads.

**Install behavior (`install-approved`).**
- Both files are validated before anything is written. A failing capabilities check denies the whole install and nothing is written.
- Default path (`--capabilities-file` not given): the capabilities file is absent from the approved commit and absent from the working copy. The policy is installed alone and the result reports `capabilities: "absent"`. No failure. Any previously installed capabilities file is removed, so a stale declaration never stays next to a newer policy (fail-closed).
- Explicit path (`--capabilities-file REL` given) and REL is not committed on the approved commit: `DENY INSTALL_NOT_COMMITTED`, nothing written. An explicitly named file that is missing is a refusal, not `absent`.
- The capabilities file is present in the working copy but not committed on the approved commit: `DENY INSTALL_NOT_COMMITTED`, nothing written.
- The capabilities file is committed but fails the strict schema (see "Installed file is strict"): `DENY RUNTIME_CAPABILITIES_INVALID`, nothing written.
- The capabilities file is committed and valid: installed with the policy. The result reports `capabilities: "installed"`, or `"already_installed"` when the installed bytes are identical.
- Installation is idempotent. Re-running with identical policy and capabilities returns `ALREADY_INSTALLED`.

**Check and status.** When `check` gets no `--runtime-capabilities` flag, it reads the installed file:
- Absent: `runtimeCapabilities` is undefined, so the decision is `RUNTIME_UNSUPPORTED` (unchanged fail-closed).
- Present and valid: used as the runtime input for the normal policy and runtime checks.
- Present but unreadable, not JSON, schema-invalid, or missing `by_model` / a listed model's entry (strict rule above): `DENY RUNTIME_CAPABILITIES_INVALID` (exit 1), with the reasons. Nothing is inferred.
- An explicit `--runtime-capabilities FILE` still overrides the installed file.
- Execution CLI entry (RPL-542): `scripts/cross-runtime-codex-run.mjs` reads the installed file through the same `readInstalledCapabilities`, and only there. Absent gives `RUNTIME_UNSUPPORTED` before spawn. Invalid gives `BLOCKED RUNTIME_CAPABILITIES_INVALID` (exit 3) before spawn. The CLI takes no capabilities file argument. There is no automatic read in the runner or the policy resolver: they only receive the value through deps from the entry.

**What this proves and what it does not.** This file is an **Owner declaration** of what the runtime supports, approved by the same trusted-source path as the policy. It is not runtime proof. A declared model is not evidence that a live session actually ran that model at that effort. Effective-model evidence comes from usage observation (RPL-419), not from this file. A wrong declaration is caught only by that observation, so the Owner review of the file is the approval step and usage observation is the later check.

**Limits.** Installation writes two files one after another, each by atomic rename, and rolls back the first if the second fails. A crash between the two renames can still leave a mismatched pair (policy from one version, capabilities from another). Re-running `install-approved` repairs it. The install does not run the `validate --runtime-capabilities` rule (every enabled policy model declared by the capabilities); the resolver's runtime check still fails closed for anything undeclared.

**Upgrade impact (RPL-436).** An installed capabilities file in the legacy format (no `by_model`, or a listed model with no `by_model` entry) makes every `check` without `--runtime-capabilities` deny with `RUNTIME_CAPABILITIES_INVALID`. This check runs before the policy is evaluated, so it denies even when the policy is a valid ACTIVE file. `status` shows `runtime_capabilities.state: invalid`. If the trusted commit's capabilities file is also legacy, `install-approved` denies with `RUNTIME_CAPABILITIES_INVALID`, writes nothing, and the old installed file remains. Recovery: add `by_model` with an entry for every model in that provider's `models` to the file in the approved policy repo, commit it, then re-run `install-approved` from that trusted commit.

`apply` and `rollback` do not change the capabilities file. After either one, the installed capabilities stay as they were. To realign them with a policy version, re-run `install-approved` from the trusted commit that carries the matching capabilities file.

**Decision code.** `RUNTIME_CAPABILITIES_INVALID` (DENY) is returned by:
- `check` (and `status` reports the state) when the installed file is present and fails the strict schema;
- `install-approved` when the committed capabilities file fails the strict schema.

It is not part of `resolveModelSelection`.

Tests: FX-MP-054 to FX-MP-070 in `scripts/test-model-policy.mjs` (FX-MP-068 strict `by_model`, FX-MP-069 explicit missing file denied, FX-MP-070 review_grades provider). The install refusals use the codes in the list above, plus `RUNTIME_CAPABILITIES_INVALID` for a committed capabilities file that fails the schema (nothing is written). When the policy is already installed and only the capabilities changed, only the capabilities file is replaced (no archive). When a capabilities removal happens, the result carries `capabilities_removed: true`.

## 신모델 대응 절차 (new model onboarding)

Run these in order. Each step has an owner check; do not skip ahead.

The one place to change is the registry in the private policy repo: `models`, `roles` and `review_grades` in the policy file, plus the runtime capabilities file on the same commit. No public source, skill or instruction needs an edit for a new model.

1. **평가 추가**: record the new model in the evaluation material (outside the policy). Set `evaluation_ref` only as an opaque pointer when you draft. The resolver ignores it.
2. **비교**: compare the candidate against the current models on the same real tasks. Note quality, latency, and cost per task. Evaluation output is not a permission.
3. **스윗스팟**: pick the effort and mode (standard or fast) that gives the best result for the lowest cost on each role. Keep xhigh and max OFF unless they clearly win.
4. **업무 검증**: run the chosen selection on representative real work in a sandbox. Record the outcome as evaluation data.
5. **변경안**: write a candidate file with `status: DRAFT`, the new model entry (`family`, `version`, `id`, exact effort/mode ON/OFF), updated `roles[role].allowed` and `default`, and `previous_version` set to the current active `policy_version`.
6. **검증·diff**: `model-policy.mjs validate CANDIDATE --runtime-capabilities RUNTIME.json` must pass, and `model-policy.mjs diff CANDIDATE` must show only the intended ON/OFF and default changes.
7. **Owner 승인**: the Owner reviews the diff and sets `status: ACTIVE`, `approved_by`, `approved_at` on the candidate. No agent may set these fields. This is a convention enforced by review, not by code: see "Approval trust model" below.
8. **apply**: `model-policy.mjs apply CANDIDATE` in an interactive terminal. The operator types the new `policy_version` to confirm. The previous version is archived and the active file is replaced at mode `0600`.

### Approval trust model (what the checks do and do not prove)

- `approved_by` and `approved_at` are a **declaration**. The code checks that they are present and that `approved_at` parses. It does not verify who the approver is.
- **File write access to the execution location equals approval authority.** Anyone who can write the active file, or both the candidate and the active file, can make a policy ACTIVE by writing its fields directly, with no `apply` at all. `apply` does not add a security boundary over that.
- The **TTY check on `apply` is a mistake-guard, not a security boundary.** It stops a scripted or non-interactive run (for example a closed stdin with an arbitrary `approved_by`) from applying by accident. A process that can allocate a pseudo-terminal, or call `applyPolicy` directly with its own `isTTY`/`confirm` options, bypasses it. The library seam (`options.isTTY`, `options.confirm`) is for tests and programmatic callers; the environment cannot set it.
- `rollback` sits behind the same TTY gate as `apply` (`ROLLBACK_REQUIRES_TTY`, confirmation by typing the target version). It is the same class of write and carries the same authority assumption, so the same limits apply.
- Where a stronger boundary is needed, it must come from outside this code, for example filesystem ownership of the execution directory, or a signed approval. Neither is implemented here.
9. **Runtime 회귀**: run the guard path with a real runtime adapter for the new selection. The runtime must report the effective model, effort and mode. Compare them with `compareEffective`. A `MISMATCH` or `UNKNOWN` result (reported as `UNVERIFIED_CONFIG`) blocks the change from being treated as verified. Roll back with `model-policy.mjs rollback` if regression fails.

## Effective settings comparison

`compareEffective({ requested, effective })` in `agent-manifest-guard.mjs` compares `model`, `effort`, and `mode` (`standard|fast`):

- Per field: `MATCH` when both sides are known and equal, `MISMATCH` when both are known and differ, `UNKNOWN` when either side is missing or `"UNKNOWN"`.
- Overall: any `MISMATCH` -> `MISMATCH`; otherwise any `UNKNOWN` -> `UNKNOWN`; otherwise `MATCH`.
- **`UNKNOWN` is reported as `UNVERIFIED_CONFIG` (`label`) and is never presented as a match or as PASS.** The vocabulary follows the PR #220 contract. No code is imported from it.

## Guard integration (RPL-116)

`preflightDispatch(manifest, capability, { modelPolicy, modelPolicyEnv, requireModelPolicy, runtimeModelCapabilities })`:

- All three absent: unchanged behavior, no policy check.
- `modelPolicy` (object) supplied: the caller loaded it. The resolver still rejects drafts (`POLICY_NOT_APPROVED`) and invalid files.
- `modelPolicyEnv` (env object) supplied: the guard reads **only the execution location** through `loadExecutionPolicy` (see the path table). A missing or draft file blocks with `POLICY_MISSING` or `POLICY_NOT_APPROVED`.
- After all existing checks pass, the manifest is mapped to a tuple (`provider = requested.provider ?? runtime.id`, `effort = requested.reasoning`, `mode = requested.fast ? fast : standard`, `role = manifest.role`). Any DENY returns `BLOCKED` with that code.
- `requireModelPolicy: true` with no policy: `BLOCKED` with `POLICY_MISSING`. This is the require-policy flag. It defaults to off so CI does not break.

The guard keeps its generic reasoning allowlist (`low|medium|high|max`) as a capability constraint. The policy does not widen it.

## Review grades: `review_grades` (RPL-395)

An optional top-level key of the private policy file. It answers one question: which reviewer
(provider, model, effort) is a recommended reviewer for a change of a given review grade. The grade is a recommendation, not a merge basis. The public repository
never names the models; the names live only here, in the private file.

- Grades, low to high: `low`, `standard`, `high`, `gate`, `expert`. The public criteria are in `config/review-policy.json`.
- Shape: `review_grades: { <grade>: [ { provider, model, effort }, ... ] }`. Keys are optional. An absent key means the feature is not in use.
- Validation (`validateModelPolicy`): every tuple must name a model in the same policy, that model must be `enabled`, and the effort must be `true` for that model. Unknown grade keys, duplicates inside one grade, and non-object values are rejected. The `mode` is not part of a reviewer tuple.
- Provider (RPL-436): a tuple's `provider` must be `anthropic` or `openai`. Any other value is a validation error. This rule covers `review_grades` tuples only; `models[].provider` is not restricted by it. The error comes from `validateModelPolicy`, so the whole policy becomes `POLICY_INVALID`. `resolveModelSelection` and `selectDefault` then deny runtime model checks as well, not only review grading. RPL-401로 검수 영수증 체계는 제거됐다(영수증 경로의 legacy 규칙·provider 매핑도 함께 제거).
- `resolveReviewGrade(policy, {provider, model, effort})` returns the highest grade whose list contains the tuple, or `null`. Use it only on a policy that passed validation (`loadExecutionPolicy`).
- `reviewerDefaults(policy, grade)` returns a copy of that grade's tuples (`[]` when absent). An unknown grade name throws.
- Only an ACTIVE policy counts. A DRAFT file that carries `review_grades` is ignored for execution (`POLICY_NOT_APPROVED`).

RPL-401로 검수 영수증 체계는 제거됐다. 병합 판정은 `scripts/lib/merge-boundary.mjs`와 `scripts/lib/merge-boundary-guard.mjs`가 한다.

Same-grade substitution: another provider's tuple listed at the same grade is not a downgrade. Conditions (also in `config/review-policy.json` `rules`): the active private policy allows it, the reviewer runs independently, the requested effort is applied, the reviewer is independent of Writer and Main, and it reviews the same pinned HEAD. On a usage-limit error, do not repeat the same call. Use one same-grade substitute; if none exists, mark that review lane BLOCKED.

## Agent 모델 가드 (RPL-142)

Claude Code PreToolUse(tool_name `Agent`, 옛 이름 `Task`, matcher `^(Agent|Task)$`)에서 정책 밖 모델·강도의 작성·검수 서브에이전트를 실행 전에 막고, 자동으로 고르지 않는 모델은 Owner 확인을 받는다. 판정은 `scripts/lib/agent-model-guard.mjs`가 하고, 훅 진입점은 `scripts/oh-my-ai.mjs`다. 훅 명령은 `claude/settings.json`에 있고 설치기(`scripts/merge-runtime-hooks.mjs`)가 배포한다.

- 역할: `subagent_type`의 마지막 비어 있지 않은 콜론 구간을 NFKC 정규화 → 소문자 → 영문·숫자 아닌 문자 제거한 이름으로 정한다. `harnesswriter`는 writer, `independentreviewer`는 reviewer다. 대소문자·구분자(공백·밑줄·하이픈)·제로폭 문자·끝 콜론·플러그인 접두어 차이는 같은 역할로 본다. `independent-reviewer-helper`처럼 이름이 더 긴 Agent는 통과한다.
- 강제 모델: `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`가 켜져 있으면(빈 값·0·false·no·off가 아니면) 요청한 model·effort가 무시되므로 두 역할을 거부한다.
- 정책 사용 여부: 정책 파일 없음 + `OH_MY_AI_POLICY_APPROVED_SHA` 없음 + 설치 기록 없음 + `OH_MY_AI_POLICY_TRUSTED_SOURCE` 없음이면 기존 계약대로 통과한다. 하나라도 있으면 정책을 쓰도록 설정된 것이다. 저장소는 `OH_MY_AI_POLICY_TRUSTED_SOURCE`를 기본으로 설정하지 않는다(클라우드 환경에서 Owner가 설정한다).
- 설정된 정책은 발효(ACTIVE)되고 검증을 통과해야 하며, 설치 커밋과 승인 SHA가 같다고 `approval_drift` 판정이 확인해야 한다. 파일 없음·깨짐·DRAFT·불일치·판정 불가는 거부다.
- 모델: 요청 `model`이 필요하다. `claude-`로 시작하는 정확한 ID는 그대로 쓴다. 별칭(opus·haiku·sonnet·fable)은 환경 변수 `ANTHROPIC_DEFAULT_<이름>_MODEL`이 있으면 그 값, 없으면 정책의 같은 family 활성 모델 중 가장 높은 version이다. 같은 최고 version이 둘 이상이면 거부한다. `inherit`·빈 값은 거부한다.
- 강도: 요청 `effort`가 필요하다. `inherit`·빈 값은 거부한다. Agent의 effort 입력은 Claude Code 2.1.292부터 지원되므로, 그 전 버전에서는 두 역할 호출이 모두 거부된다. 거부 메시지에 이 버전 조건을 적는다. 모드는 `standard`다.
- 판정은 `resolveModelSelection`(provider anthropic, 설치된 runtime capabilities)을 그대로 쓴다. ALLOW가 아니면 거부한다.
- 건별 Owner 승인: 판정이 ALLOW여도 그 모델이 어느 역할의 `default`, 발효 중인 `temporary_overrides`, `review_grades` 어느 등급에도 없으면 자동으로 고르지 않는 모델이다. 통과시키지 않고 Claude Code 확인 창(`permissionDecision: "ask"`)으로 넘긴다.
  - 모델 단위로 본다. 기본값인 모델의 다른 허용 강도나, 작성 역할이 검수 등급에 있는 모델을 지정하는 요청은 묻지 않는다. 만료됐거나 시작 전인 override는 세지 않는다.
  - 모델 이름은 공개 코드에 적지 않는다. 정책을 바꾸면 대상도 따라 바뀐다. 허용 목록에만 남은 이전 모델도 대상이 된다. 묻지 않게 하려면 Owner가 정책의 기본값이나 검수 등급에 넣는다.
  - 확인 창 조건은 병합 가드(`askEnvelopeProblem`)와 같다. 권한 모드가 default·acceptEdits·auto이고 하위 에이전트 요청(`agent_id`)이 아닐 때만 묻는다. 그 밖(모드 없음 포함)은 `OWNER_APPROVAL_REQUIRED`로 거부한다.
  - 확인 문구에는 역할, 요청한 model·effort, 이번 1회만 허용된다는 점, 비용이 클 수 있다는 점을 적는다.
- 거부 메시지는 한국어이며 코드와 사유에 맞는 해결 안내만 쓴다(아래 표). 정책 파일 내용은 출력하지 않는다.
- 판정 예외는 두 역할 Agent에서만 거부다. 다른 PreToolUse 가드(병합·push·승인 레벨·Jira)는 바뀌지 않는다.

| 거부 사유 | 해결 안내 |
| --- | --- |
| 정책 없음·깨짐·미승인, 승인 커밋과 불일치·판정 불가, 실행 환경 정보 없음·오류 | `ohmyai models status`로 확인. 설치 직후면 잠시 뒤 재시도. 클라우드면 정책 저장소를 붙여 새 세션 시작. 그래도 같으면 Owner에게 알림 |
| 승인 SHA 없음·서로 다름, 승인 설정 파일 오류 | `ohmyai models status`로 확인하고 Owner에게 알림(승인 SHA는 Owner만 바꾼다) |
| 강제 모델 변수 | Owner에게 알리고, 변수를 끈 뒤 새 세션에서 재시도 |
| 건별 승인이 필요한데 물을 수 없음 | 기본값을 쓰거나 메인 대화에서 확인을 받음 |
| 판정 내부 오류 | 상태 확인 후 1회 재시도, 반복되면 Owner에게 알림 |
| 그 밖의 모델·강도 사유 | `ohmyai models default --role <역할> --runtime claude ...` 값으로 직접 지정 |

훅 실패 처리(같은 파일의 Bash 병합 가드와 같은 수준):
- 훅 명령은 `onFailure: "block"`, `timeout: 15`다. 시작 실패·비정상 종료·시간 초과는 도구 호출을 막는다.
- 실행 파일(`$HOME/.local/bin/oh-my-ai`)이 없으면 입력의 `subagent_type`에서 두 역할 이름을 찾아 해당할 때만 exit 2로 막는다. 다른 Agent와 빈 입력은 통과한다.
- trade-off: 훅이 완전히 깨지면 두 역할뿐 아니라 모든 Agent 호출이 막힌다. 이는 실패를 열어 두지 않기 위한 선택이다. 복구는 `make install-shared`로 다시 설치하는 것이다.

한계:
- 일반 Agent에게 검수를 맡기면 역할을 알 수 없어 막지 못한다.
- 요청값만 검사한다. 실제 적용된 모델은 확인하지 못하며, 실제 강도는 UNKNOWN이다.
- 별칭은 정책에 등록된 최신 version으로 가정한다. 런타임이 더 새 모델로 풀면 어긋날 수 있다. 정확히 고정하려면 환경 변수나 정확한 모델 ID를 쓴다.
- `SendMessage`로 기존 Agent를 재개하는 경로와 Workflow 도구는 이 훅이 검사하지 않는다.
- 실행 파일이 없을 때의 차단은 문자열 판정이다. 이름을 전각 문자로 쓰면 그 대비 판정은 빠질 수 있다(정상 설치본은 판정 모듈이 정규화한다).
- 설정된 정책인데 설치 커밋을 확인할 수 없으면(`approval_drift` 판정 불가) 거부한다. 승인 SHA를 설정하지 않고 정책 파일만 수동으로 둔 환경은 거부된다.
- 확인 창에서 허용한 사실은 누른 사람이 Owner인지 증명하지 않는다. 그 세션을 조작하는 사람이 허용했다는 뜻일 뿐이다.
- 가드는 설치 뒤에만 실행된다. 이 가드가 없던 기존 설치본은 `make install-shared`로 다시 설치해야 훅이 배포된다. setup script가 최신 dev를 받아 `make install-shared`를 실행하도록 구성된 클라우드 환경에서는 새 세션에 자동 적용된다. 이미 떠 있거나 재개한 컨테이너는 setup script가 다시 돌지 않으므로 이 경로로는 적용되지 않는다.

## Verification

`make test-model-policy` runs `scripts/test-model-policy.mjs` (FX-MP-071 onwards cover temporary overrides, `default` and the first install; FX-MP-032..043 cover non-interactive approved install, see above. Earlier: 44 fixtures: draft rejection, review_grades diff removal/addition (FX-MP-031), env path cannot unlock execution, unsupported option -> `POLICY_INVALID` at validate and `RUNTIME_UNSUPPORTED` at resolve, xhigh default OFF, fast independent, default specificity and `NO_DEFAULT`, diff, apply, rollback, compareEffective, cost_limits advisory, check provenance (FX-MP-026), apply TTY gate (FX-MP-027), rollback TTY gate (FX-MP-030), XDG `via` labels (FX-MP-028), `substitutions`-less policy DENY (FX-MP-029)). The apply tests pass an explicit in-process confirm seam; no test relies on a real terminal. Every test passes explicit temp `HOME` and `XDG_CONFIG_HOME`; none reads the real $HOME or XDG config. `profiles/example/model-policy.json.example` is a `DRAFT` placeholder template that must validate and must not execute.
