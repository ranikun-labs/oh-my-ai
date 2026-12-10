# Model Policy Contract

> **Status:** Draft, library + standalone CLI only. Not wired into a dispatch runtime, not an orchestrator, no server, DB, AI selector, GUI or cost engine. The actual policy values are private and never live in this public repository.

## Problem and boundary

Model, effort, and mode choices must be changeable by the Owner without editing public skills. Public source carries **no model names and no personal preferences**. The Owner keeps a private, approved policy file. This module validates it, decides ALLOW or DENY for one requested selection, picks a role default deterministically, and manages the active file through diff / apply / rollback.

- `scripts/lib/model-policy.mjs`: `validateModelPolicy`, `resolveModelSelection`, `selectDefault`, `loadExecutionPolicy`, `describeActivePolicy`, `readPolicyFile`, `diffPolicies`, `applyPolicy`, `rollbackPolicy`.
- `scripts/model-policy.mjs`: `status | validate | check | diff | apply | rollback` CLI.
- `scripts/lib/agent-manifest-guard.mjs`: optional gate in `preflightDispatch`, and `compareEffective`.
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
| Execution (guard via `modelPolicyEnv` or `loadExecutionPolicy`), `status`, `apply`, `rollback` | The **default location** `${XDG_CONFIG_HOME}/oh-my-ai/model-policy.json` when `XDG_CONFIG_HOME` is an absolute path, else `~/.config/oh-my-ai/model-policy.json`. The override is honored **only** if that default file is a valid `status: ACTIVE` policy that sets `"allow_path_override": true` (the same opt-in idea as the git-identity approach; that reference is not in this repository, so the rule is implemented as written here). |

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

Selection (`selectDefault({ policy, role, runtime, risk })`, no AI call):

1. The key must be a concrete runtime and `risk` in `low|medium|high`. Otherwise `NO_DEFAULT`.
2. Matching rules are those where `runtime` equals the key or is `*`, and `risk` equals the key or is `*`.
3. Most specific wins: an exact runtime outranks an exact risk (exact runtime + wildcard risk beats wildcard runtime + exact risk). Ties cannot occur because each slot is unique.
4. No match -> `NO_DEFAULT`. **Blocked, never a fallback** to another rule or model.
5. The result is only a candidate tuple. It still must pass `resolveModelSelection`, which adds the runtime-support check.

### Tuple

`{ "provider": "...", "model": "...", "effort": "low|medium|high|xhigh|max", "mode": "standard|fast" }`. The provider/model must exist in `models`.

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
| `diff CANDIDATE` | Reads the dry-path active file and reports changes: `ON`/`OFF` for model enablement, effort and mode flags; `ADDED`/`REMOVED`/`CHANGED` for allowed tuples, role defaults, substitutions, cost_limits, and `review_grades` entries (`review_grades.<grade>[provider/model@effort]`). A removed reviewer shows as `REMOVED`, so weakening a gate list is visible. Works for drafts. |
| `apply CANDIDATE` | Only a candidate with `status: ACTIVE` and approval fields. Its `previous_version` must equal the current active `policy_version` (or be `null` if none). **Requires an interactive TTY on stdin**: otherwise `DENY APPLY_REQUIRES_TTY` before anything is read or written. The operator then types the candidate's `policy_version` to confirm (anything else: `DENY APPLY_NOT_CONFIRMED`, nothing written). Steps after confirmation: copy the current active to `model-policy.<active version>.json` (refused if that archive differs), then replace the active file atomically with mode `0600`. Manual only. |
| `trust-source --repo-url URL --branch B` | Registers the trusted policy source (`policy-source.json`). **TTY gate**: needs an interactive terminal; the operator types `<remote_url>@<branch>`. Refused on a conflict with the env source. See "Non-interactive approved install". |
| `trusted-source --policy-repo DIR [--field NAME]` | Checks the trusted source and that `origin` matches it, without fetching. Prints the branch with `--field branch`. |
| `install-approved --policy-repo DIR --file REL_PATH` | Non-interactive install of the approved file from the trusted branch's remote-tracking ref. No TTY gate: every check must pass, or it is `DENY` with a specific code and nothing is written. No ref or remote flag exists. See "Non-interactive approved install". |
| `rollback` | Manual only. Swaps the active file with the archived copy named by `previous_version`; the copy must be ACTIVE. Refuses with no change if anything is missing or invalid. **Same TTY gate as `apply`**: non-TTY stdin gives `DENY ROLLBACK_REQUIRES_TTY` before anything is read or written. On a TTY the operator types the target (`previous_version`) to confirm; anything else gives `DENY ROLLBACK_NOT_CONFIRMED` and nothing is written. |

The resolver never reads evaluation data, and nothing calls `apply` or `rollback` automatically.

### `status` output

`describeActivePolicy()` returns the same object as `model-policy.mjs status` (JSON). Consumers read approval state from these fields and must not infer it:

| Field | Meaning |
| --- | --- |
| `status` | Validation / execution result, unchanged: `VALID`, `POLICY_NOT_APPROVED`, `POLICY_MISSING`, `POLICY_INVALID`. |
| `policy_status` | The file's own `status`: `ACTIVE`, or `DRAFT*`. Present when the file is readable and valid. |
| `approved_by` | Owner identity, **masked by default** as first character + `***` (e.g. `o***`). Full value only with `describeActivePolicy(env, { showApprover: true })` or `model-policy.mjs status --show-approver`. `null` when absent (always `null` for drafts). |
| `approved_at` | ISO-8601 approval timestamp from the file, or `null` when absent. |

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

**What counts as approval:** the policy file is committed on that remote-tracking ref, which the Owner-approved merge reached. Nothing else counts: not another remote branch (for example `origin/agent-feature`), not a local branch, not a tag, not a raw SHA, not a working-tree file, and not an untracked or ignored copy. `@{upstream}` and other ref expressions are refused by the flag removal.

**Checks (all must pass, in this order; the first failure wins):**

| Order | Code | Condition |
| --- | --- | --- |
| 1 | `SOURCE_NOT_REGISTERED` / `SOURCE_CONFLICT` / `SOURCE_INVALID` | The trusted source resolves (see rules above). |
| 2 | `INSTALL_SOURCE_INVALID` | `--policy-repo` is the root of a git repo; `remote.origin.url` normalizes to the trusted `remote_url` (any other origin is refused, and the setup script does not fetch in that case); the trusted branch exists as `refs/remotes/origin/<branch>`; `--file` is a clean relative path (no absolute path, no `..`, no empty segment). |
| 2a | `INSTALL_SHA_MISSING` / `INSTALL_SHA_MISMATCH` (RPL-475) | No usable approved SHA (missing, not a full 40/64-char hex, or env and file disagree) is `INSTALL_SHA_MISSING` or `MISMATCH`. A trusted tip that is not exactly the approved SHA is `INSTALL_SHA_MISMATCH`. See "Approved commit SHA". |
| 3 | `INSTALL_NOT_COMMITTED` | The file is not in that commit's tree as a regular blob (mode 100644/100755; a symlink or tree is `INSTALL_SOURCE_INVALID`). |
| 4 | `INSTALL_WORKTREE_MISMATCH` | The working-tree file is missing, a symlink, untracked or ignored (`ls-files --error-unmatch`), has staged or unstaged changes (`status` for that path), or its bytes differ from the approved blob. |
| 5 | `POLICY_INVALID` | The file fails the existing validator (for example ACTIVE without `approved_by`, or `approved_at` that does not parse). |
| 6 | `POLICY_NOT_APPROVED` | `status` is not `ACTIVE`. |
| 7 | `ALREADY_INSTALLED` (ALLOW) | The active file is already byte-identical to the approved file. This is a no-op, so repeated session starts are safe. |
| 8 | `POLICY_INVALID` | `previous_version` rule, same as `apply`: it must equal the active `policy_version` (or be `null` when no active exists), and the same version with different content is refused. |
| 9 | `INSTALLED` (ALLOW) | The active version is archived to `model-policy.<previous>.json` (same as `apply`), then the file is replaced atomically at mode `0600`. |

Steps 8 and 9 use the same write path as `apply` (`replaceActivePolicy` in `scripts/lib/model-policy.mjs`). Only the gate differs: `apply` requires a TTY and a typed confirmation; `install-approved` has no prompt.

**Output and source record:** the JSON result carries `source` with `remote` (always `origin`), `remote_url` (the normalized trusted slug, never a credentialed URL), `ref` (`refs/remotes/origin/<branch>`), `commit` (the full SHA of the approved commit), `file`, and `kind` (`env` or `file`). It also carries `approved_by` (the value declared in the file). Like `apply`, this is printed in the command result and is not stored in a separate audit file. The installed file itself is the approved blob.

**Trusted-source query.** `model-policy.mjs trusted-source --policy-repo DIR [--field branch]` runs checks 1 and 2 without fetching, and prints the branch on success. The setup script uses it so that the fetch uses the trusted branch and only after the origin check passes.

**Limits (not a security boundary):**
- A local user who can write the policy repo (including its remote-tracking refs and `origin` config), the environment, or `~/.config/oh-my-ai/` can forge the approval, for example by editing the config or moving a remote-tracking ref. The same applies to receipts and to `apply`. Stopping this needs a control outside this code, such as signed commits, a protected remote read by the trusted checker, or a root-owned config.
- The check trusts the local clone's view of `refs/remotes/origin/<branch>`. `scripts/cloud-setup-model-policy.sh` fetches that ref first. If the fetch fails, it skips and leaves the active policy unchanged.
- **Cloud new-container only.** `scripts/cloud-setup-model-policy.sh` is meant for a cloud session that starts in a fresh container. Do not wire it to a local `SessionStart` hook. On a machine that stays up, a rollback can be undone by the next run: the install sees the newest approved file as missing from the active location and installs it again. Rollback on such a machine is only durable when the script is not run afterwards.
- `approved_by` remains a declaration. The code checks presence and format only.
- `apply` and `rollback` are unchanged and still need a TTY. `install-approved` is the only non-interactive write path. `trust-source` is TTY-gated like `apply`.

**Cloud session start:** `scripts/cloud-setup-model-policy.sh` runs `model-policy.mjs trusted-source --field branch`, then `git fetch origin +refs/heads/<branch>:refs/remotes/origin/<branch>` in the policy repo, then `install-approved` for `policy/model-policy.v5.3.json`. The policy repo defaults to the sibling `../ai-instructions` checkout and can be overridden with `AI_INSTRUCTIONS_DIR` (and the file with `AI_INSTRUCTIONS_POLICY_FILE`). With no trusted source, or if the repo is missing, not a git repo, origin does not match, or the fetch fails, it prints `skip` and exits 0. A denied install also exits 0 with the reason printed, so session start never fails because of the policy. Fail-closed still holds: without an installed ACTIVE policy the guard denies execution (`POLICY_MISSING`).

Example registration (generic; use your own host, owner, repo and branch):

```sh
node scripts/model-policy.mjs trust-source --repo-url https://git.example.invalid/acme/policy.git --branch dev
# or, for a cloud environment, in the Owner-approved environment settings:
OH_MY_AI_POLICY_TRUSTED_SOURCE="git.example.invalid/acme/policy@dev"
```

Tests: FX-MP-032 to FX-MP-053 in `scripts/test-model-policy.mjs` (fixture git repos in temp dirs; no real `$HOME` or XDG config). The origin URL in fixtures is a fake hosted URL rewritten to a local bare repo with `url.<path>.insteadOf`.

## Approved commit SHA (RPL-475)

`install-approved` installs only the commit the Owner approved. Approval of the branch alone is not enough: a newer commit on the trusted branch is refused until the Owner approves its SHA.

**Where the approved SHA comes from (Owner configuration only):**
- Environment variable `OH_MY_AI_POLICY_APPROVED_SHA`, set in the cloud environment's Owner-approved settings, or
- `approved_sha` in `policy-source.json`, the same file as the trusted source (optional field, next to `remote_url` and `branch`).
- Never from the policy file, the repo, a branch name, or a tag. Both sources are read on every install.

**Rules (fail-closed; no ancestor check, no warn-only mode):**
- The value must be a full commit SHA: 40 or 64 hex characters (case-insensitive). Short SHAs, branch names, and other text are `INSTALL_SHA_MISSING`.
- No value anywhere is `INSTALL_SHA_MISSING`.
- Both sources set and different is `INSTALL_SHA_MISMATCH`. Both set and equal is accepted (`approved_sha_via: "both"`).
- The trusted branch tip (`refs/remotes/origin/<branch>`) must be exactly the approved SHA. Otherwise `INSTALL_SHA_MISMATCH`, and nothing is written.
- The policy and the capabilities file are both read from that one commit, so they cannot come from two commits. A capabilities file committed later than the approved policy commit is refused.
- The same approved SHA again is idempotent: `ALREADY_INSTALLED`.
- A refusal keeps the existing installed policy and capabilities unchanged, and writes no archive.

**Owner one-time setup (Cloud, no per-session input).** The values live in the Cloud environment settings, so every session reads them at start without anyone typing them. This document contains no real values.
1. In the Cloud environment settings (Owner-approved), set `OH_MY_AI_POLICY_TRUSTED_SOURCE` to `<host/owner/repo>@<branch>` and `OH_MY_AI_POLICY_APPROVED_SHA` to the full 40- or 64-character SHA. Use the values from the Owner's environment.
2. The SHA is the commit on the trusted branch that carries the approved policy and capabilities. Take it at approval time, from the trusted branch tip.
3. Why the environment and not `policy-source.json`: a Cloud container starts fresh each session, so a file written into the config directory does not persist. `policy-source.json` is the local setup. Cloud uses the environment only.
4. Verify once: start a Cloud session. The install output shows `approved_sha`, `code` (`INSTALLED` or `ALREADY_INSTALLED`), and `runtime.active`. `runtime.active: true` also needs the capabilities file in the approved commit.

**Impact of the exact-tip rule (current contract).** The approved SHA must equal the trusted tip. Any commit on the trusted branch moves the tip, including a commit that does not touch the policy. Such a commit blocks new installs with `INSTALL_SHA_MISMATCH` until the Owner updates the value. The installed policy is kept (test FX-MP-090). This applies only to a local or already-installed environment. A new Cloud session has no previous install, so until the approved SHA is updated it is refused with `POLICY_MISSING`. This is an exact-commit rule, not an ancestor check: an approved commit that is an ancestor of a newer tip is refused. Avoiding the per-commit update needs an Owner decision, because the alternatives relax the RPL-475 rule that approval is an exact commit.

**Policy release procedure:** every policy change needs a new approved SHA. Cloud sessions start in a fresh container, so there is no previously installed copy to fall back on. Until the Owner sets `OH_MY_AI_POLICY_APPROVED_SHA` (or `approved_sha`), the install is refused with `INSTALL_SHA_MISSING`, the active policy is missing, and the guard denies execution with `POLICY_MISSING`. This is fail-closed by design.

**Owner action before merge (first setup):** set `OH_MY_AI_POLICY_APPROVED_SHA` to the full SHA of the trusted-branch commit that carries the approved policy, before the first cloud session that needs the policy.

**Owner action per later policy change:** after the policy change is merged to the trusted branch, the Owner updates the value (steps 1 and 2 above) before the next session starts. A session that still has a stale value prints `INSTALL_SHA_MISMATCH`. The cost is one manual step per policy release. The benefit is that an unreviewed commit on the trusted branch never installs.
- `model-policy.mjs trust-source` rewrites `policy-source.json` with only `remote_url` and `branch`, so it drops `approved_sha`. After any `trust-source`, set the SHA again. A missing SHA fails closed.

**Output (install and runtime are reported separately):**
- `approved_sha` and `approved_sha_via` (`env`, `file`, or `both`) show which SHA was checked.
- `code` (`INSTALLED` or `ALREADY_INSTALLED`) and `capabilities` (`installed`, `already_installed`, `absent`) show what was written.
- `runtime.active` is `true` only when the active policy is `VALID` and `ACTIVE` and the installed capabilities are `valid`. `runtime.policy_status` and `runtime.capabilities_state` (`absent`, `valid`, `invalid`) give the reasons. A successful install with `runtime.active: false` is installed but not ACTIVE: `check` denies with `RUNTIME_UNSUPPORTED` until capabilities are present.
- No policy value (approver, evaluation data, private paths) is printed.

**Limit (not enforceable by the runtime).** Any process that can change the environment of the session, or write `~/.config/oh-my-ai/` (or `XDG_CONFIG_HOME`), can set the approved SHA to the trusted tip or write the active policy directly. This includes the agent itself, through a shell command in the same container. The runtime cannot block this, because the approval input and the environment live on the same machine.

Paths through which a repository file can deliver these values (checked by reading the files; not executed against the runtime):
- The `env` block of `.claude/settings.json`. The file has no `env` key today. Adding one is not a protected-path change.
- `make install-shared` (Makefile) runs `./setup.sh --install-shared`, then `scripts/cloud-setup-model-policy.sh` when `CLAUDE_CODE_REMOTE=true`. `make install` depends on `install-shared`. The Makefile calls `setup.sh`, not the other way round.
- The session-start auto-update (`scripts/lib/session-start-auto-update.mjs`, opt-in with `OH_MY_AI_AUTO_UPDATE=1`) moves the checkout and then re-runs `make install-shared` in the background. It passes its parent environment unchanged (`childEnv = { ...env }`), so a value set in the session reaches the cloud script. Only the git repository redirect variables listed in `INHERITED_GIT_REPO_ENV` are removed. `OH_MY_AI_*` values are passed through unchanged.

A change that sets an `OH_MY_AI_POLICY_*` value, or writes the policy source or the active policy file, from a repository file weakens this gate. It requires Owner confirmation. The protected-path list does not cover these files yet. That decision waits for the Owner.

Mitigation sits outside this runtime: the Owner's environment settings are the approval channel, and a cloud container that starts fresh each session limits how long a forged value survives. Do not rely on this gate against a local attacker with write access to the runtime.

## Decision: exact-commit install (RPL-475)

**Decided by the Owner:** keep the exact-commit rule. The approved SHA must equal the trusted tip. Source: Jira RPL-475, comment 11399 (Owner decision). The install logic is not changed by this decision.

### Trade-off

| Option | What it does | Why | Result |
| --- | --- | --- | --- |
| Exact tip match (adopted) | Install only when the trusted tip equals the approved SHA. Fail-closed. | Matches the RPL-475 order: a commit that differs from the approved SHA is refused, and ancestor-based allowance is not used. Simple to reason about, implemented and tested (FX-MP-080 to FX-MP-091). | Cost: any commit on the trusted branch, including one that does not touch the policy, moves the tip and blocks new installs with `INSTALL_SHA_MISMATCH` until the Owner updates the value. |
| Pin the approved SHA and check ancestry (rejected) | Install the policy and capabilities from the approved SHA commit, and check that it is an ancestor of the trusted tip. | Unrelated commits would not block installs, and an unapproved later policy change would still not install. | Rejected. It reverses the RPL-475 rule that "ancestor is allowed" is not used. It also moves the worktree check from the tip to the SHA blob (a large change to the install path). A shallow clone may not hold the SHA object (not verified). |

**Revisit condition:** reopen this decision if commits to the policy repo become frequent enough that the SHA update is needed several times a week, or if blocked new-session installs cause a real incident. Any change of the rule is an Owner decision, not an implementation change.

### Procedure

The values are set in the Cloud environment settings. There is no per-session input. This document contains no real values.
- `OH_MY_AI_POLICY_TRUSTED_SOURCE` = `<host/owner/repo>@<branch>`
- `OH_MY_AI_POLICY_APPROVED_SHA` = the full 40- or 64-character SHA of the trusted-branch commit that carries the approved policy and capabilities

**1. First-time setup (once per environment).**
1. Confirm the policy change is merged to the trusted branch and get the full tip SHA.
2. Set both variables in the Cloud environment settings.
3. Start one Cloud session and check the install output (see "Verify").

**2. Update after a new commit (`INSTALL_SHA_MISMATCH`).**
1. A new commit on the trusted branch moved the tip. Check that the commit is the one the Owner approves (a policy change, or an unrelated commit that the Owner accepts).
2. Update `OH_MY_AI_POLICY_APPROVED_SHA` to the new tip SHA in the environment settings.
3. The next session installs. The installed policy is kept until then. This applies only to a local or already-installed environment. A new Cloud session has no previous install, so until the approved SHA is updated it is refused with `POLICY_MISSING`.

**3. Recovery when a new Cloud session install fails.** Read `code` in the install output first.
- `INSTALL_SHA_MISSING`: the variable is not set or is not a full SHA. Set it (step 1).
- `INSTALL_SHA_MISMATCH`: the tip is not the approved SHA. Follow step 2 after the Owner confirms the tip.
- `INSTALL_SOURCE_INVALID` or `SOURCE_*`: `OH_MY_AI_POLICY_TRUSTED_SOURCE` is missing or does not match the policy repo origin. Fix the variable.
- `POLICY_MISSING` with no earlier `INSTALLED`: no install has succeeded in this environment yet. Run step 1.
- `runtime.active: false` after `INSTALLED`: the policy is installed but the capabilities file is missing or invalid. Check `runtime.capabilities_state`. The policy is not ACTIVE until the capabilities are valid.
- A refused install keeps the existing installed policy and writes no archive (FX-MP-086, FX-MP-089, FX-MP-090).

**Verify.** The install output shows `code` (`INSTALLED` or `ALREADY_INSTALLED`), `approved_sha`, and `runtime.active`. `runtime.active: true` needs the capabilities file in the approved commit too. Install success does not imply Runtime ACTIVE.

### Scenario map

Each row says whether the check ran here or is static. "NOT_RUN" means it has not been run in a real environment.

| Scenario | Test | Check type |
| --- | --- | --- |
| Normal install with the approved SHA | FX-MP-080 | Run (fixture repo, node test) |
| SHA missing | FX-MP-082, FX-MP-083 (short, overlong, non-hex) | Run |
| SHA mismatch (wrong SHA, env vs file conflict) | FX-MP-081, FX-MP-084 | Run |
| New Cloud session (cloud setup script with env SHA, skip paths) | FX-MP-043 | Run (fixture repo; the script runs in this sandbox) |
| New Cloud session in a real container | none | NOT_RUN (no Cloud session available here) |
| Existing good policy kept on refusal | FX-MP-086, FX-MP-089, FX-MP-090 | Run |
| Unrelated commit on the trusted branch | FX-MP-090 | Run |
| #403 auto-update (background `make install-shared`) | FX-MP-091 (Makefile guard, env inheritance, no repo-delivered approval input); `scripts/test-cloud-install-wiring.mjs` (existing, Cloud guard in `make -n`) | Static, plus the existing wiring test |
| #403 background run in a live session | none | NOT_RUN |
| Install success vs Runtime ACTIVE shown separately | FX-MP-080 | Run |

### Repo-delivered paths and the auto-update

- `make install-shared` (Makefile) runs `./setup.sh --install-shared`, then `scripts/cloud-setup-model-policy.sh` when `CLAUDE_CODE_REMOTE=true`.
- PR #403 (`feat(auto-update): RPL-481 ...`, merged (rebase, e1cf33d, 2026-12-09), branch `claude/affectionate-darwin-cmqwsu-rpl481`) is the SessionStart auto-update in `scripts/lib/session-start-auto-update.mjs`. It is opt-in with `OH_MY_AI_AUTO_UPDATE=1`. After it moves the checkout, it re-runs `make install-shared` in the background and passes its parent environment unchanged (`childEnv = { ...env }`).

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
(provider, model, effort) may approve a change of a given review grade. The public repository
never names the models; the names live only here, in the private file.

- Grades, low to high: `low`, `standard`, `high`, `gate`, `expert`. The public criteria are in `config/review-policy.json`.
- Shape: `review_grades: { <grade>: [ { provider, model, effort }, ... ] }`. Keys are optional. An absent key means the feature is not in use.
- Validation (`validateModelPolicy`): every tuple must name a model in the same policy, that model must be `enabled`, and the effort must be `true` for that model. Unknown grade keys, duplicates inside one grade, and non-object values are rejected. The `mode` is not part of a reviewer tuple.
- Provider (RPL-436): a tuple's `provider` must be `anthropic` or `openai`. Any other value is a validation error. This rule covers `review_grades` tuples only; `models[].provider` is not restricted by it. The error comes from `validateModelPolicy`, so the whole policy becomes `POLICY_INVALID`. `resolveModelSelection` and `selectDefault` then deny runtime model checks as well, not only review grading. In the merge receipt path, an invalid policy is not used and the legacy rule applies (see below). The receipt's `claude`/`codex` names are mapped to these two in `scripts/lib/review-receipt.mjs` (RPL-421).
- `resolveReviewGrade(policy, {provider, model, effort})` returns the highest grade whose list contains the tuple, or `null`. Use it only on a policy that passed validation (`loadExecutionPolicy`).
- `reviewerDefaults(policy, grade)` returns a copy of that grade's tuples (`[]` when absent). An unknown grade name throws.
- Only an ACTIVE policy counts. A DRAFT file that carries `review_grades` is ignored for execution (`POLICY_NOT_APPROVED`).

How the merge receipt uses it (`scripts/lib/review-receipt.mjs`):

- If a valid ACTIVE policy with `review_grades` loads, the receipt's reviewer tuple (provider, model, effort) must resolve to a grade at or above the receipt grade. An unlisted tuple is denied (`review_receipt_insufficient`), and so is a tuple that is only listed at a lower grade (no downgrade).
- If no such policy loads, the legacy block of `config/review-policy.json` (DEC-077) decides `low`, `standard`, and `gate` exactly as before. Legacy judges Claude reviewers only. `high` and `expert` are denied with "HIGH/EXPERT 등급은 비공개 review_grades가 필요합니다".
- A policy file that exists but fails validation is not used for the decision. The receipt then falls back to legacy. Known edge: a broken private policy therefore lets `gate` fall back to the legacy Claude rule. Repair or remove the file to get the strict path back.

Same-grade substitution: another provider's tuple listed at the same grade is not a downgrade. Conditions (also in `config/review-policy.json` `rules`): the active private policy allows it, the reviewer runs independently, the requested effort is applied, the reviewer is independent of Writer and Main, and it reviews the same pinned HEAD. On a usage-limit error, do not repeat the same call. Use one same-grade substitute; if none exists, mark that review lane BLOCKED.

Receipts: `scripts/review-receipt.mjs record --reviewer-provider <codex|claude>` stores the provider. A receipt without the field is treated as `claude`.

Delta receipts (RPL-395 Delta, `config/review-policy.json` `delta`): `--review-kind delta --base-sha <full SHA> --delta-grade <grade>`. The `grade` field stays the PR's full grade.
- A delta is accepted only on top of a stored full receipt for the same PR at `base_sha` (its verdict is MERGE_READY or CHANGES_REQUIRED, its grade is at least the PR grade, and its reviewer still passes the current policy).
- The delta reviewer must satisfy `delta_grade` (same private or legacy rules).
- `delta_grade` below the PR grade is allowed only when every changed file (`git -c core.quotePath=false diff --no-renames --name-only -z base_sha head_sha`, run in the guard's working directory) matches `delta.low_risk_paths` and matches no boundary path. The low-risk list is only `docs/context/**` and `docs/examples/**`. Wider low-risk lists (for example other docs, fixtures, or non-boundary skills) are a follow-up, not in this PR, because gate-relevant documents and skills live under those directories. Any other file is a boundary (fail-closed allowlist). If the changed files cannot be determined (no git, unknown SHA), the delta cannot go below the PR grade.
- PR grade (D1): the maximum grade over all full receipts of the PR. A receipt or delta whose `grade` is not that maximum is denied. This blocks lowering a grade by re-recording.
- The delta base must be the PR's latest full receipt (the last one appended). A base that is an older full, or a missing one, is denied. The base must be on the PR maximum grade, and a delta on the same SHA as its base is denied.
- While the latest full has unresolved findings (verdict not MERGE_READY, or BLOCKER or MAJOR above 0), `delta_grade` must be at least the PR grade.
- Full receipts are append-only per PR, in `pr-<n>.fulls/` (ordered by append index, names `^\d{8}-…json`). A full receipt is written to the history first and to `pr-<n>.json` second. A full receipt whose content differs from the history's last entry is denied (`review_receipt_invalid`), which covers an interrupted or out-of-order write. A later record never overwrites an earlier one, including a record on the same SHA. The latest receipt (`pr-<n>.json`) is overwritten as before, and the merge still pins to its SHA. A delta does not change the full history.
- Known limit: the guard checks the diff of the SHAs it is given. It does not check what the delta reviewer actually read.

Known limits: the receipt is an unsigned local file (a reminder device, not a security boundary). The policy file is trusted the same way as the rest of the active policy (see "Approval trust model").

## Verification

`make test-model-policy` runs `scripts/test-model-policy.mjs` (56 fixtures; FX-MP-032..043 cover non-interactive approved install, see above. Earlier: 44 fixtures: draft rejection, review_grades diff removal/addition (FX-MP-031), env path cannot unlock execution, unsupported option -> `POLICY_INVALID` at validate and `RUNTIME_UNSUPPORTED` at resolve, xhigh default OFF, fast independent, default specificity and `NO_DEFAULT`, diff, apply, rollback, compareEffective, cost_limits advisory, check provenance (FX-MP-026), apply TTY gate (FX-MP-027), rollback TTY gate (FX-MP-030), XDG `via` labels (FX-MP-028), `substitutions`-less policy DENY (FX-MP-029)). The apply tests pass an explicit in-process confirm seam; no test relies on a real terminal. Every test passes explicit temp `HOME` and `XDG_CONFIG_HOME`; none reads the real $HOME or XDG config. `profiles/example/model-policy.json.example` is a `DRAFT` placeholder template that must validate and must not execute.
