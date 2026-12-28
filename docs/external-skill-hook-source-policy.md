# External Skill / Hook Source Policy

## Status

This document is v1.5. It applies from the point Owner approves it and it is merged into `dev`.

This is a policy document, not code enforcement. No integrity checker, selector, or loader exists for
`external-sources/`. Building any of them needs separate Owner approval.

## Purpose

Define how oh-my-ai keeps, reviews, and uses external skill and hook bundles. External material is kept as
an original copy that can be checked against its source, and only the parts that are actually needed are
delivered to an agent. Nothing external becomes runtime behavior by being stored.

The v1 principles still hold: layers, hooks disabled by default, no automatic merge, fail closed on name
conflicts, and recorded source, version, and license. v1.5 adds where original material is stored and the
manifest format that records it.

## Background

Superpowers exposed a boundary problem: copying an external bundle directly into `skills/` makes vendor
skills look the same as core oh-my-ai skills. The same problem will repeat when local-only skills,
project-specific skills, or other vendor bundles appear.

The harness needs a clear boundary between:

- source material kept for reference or later use (`external-sources/`)
- runtime shared skills exposed to agents (`skills/`)
- hook behavior explicitly owned by oh-my-ai

## Source Layers

### core

`core` is the set of skills, hooks, scripts, and instructions directly owned by oh-my-ai.

Core skills are the current runtime shared skills. They live under `skills/` and are installed through the
existing shared install flow.

Core hooks are the hook behavior intentionally owned by this repo, such as `codex/hooks.json`,
`claude/settings.json`, and scripts they call.

### local

`local` is user-machine or account-specific material.

Examples:

- private skills tied to a personal workflow
- account-specific hook settings
- local scripts under `profiles/local/`
- uncommitted runtime configuration under a user's home directory

Local material must not be promoted into core by accident. Local material must not be committed into the
public core repo unless intentionally generalized.

### project

`project` is material owned by a specific target repository or work domain.

Examples:

- a project `AGENTS.md`
- project-only skills
- repo-specific hook behavior
- `docs/context/` files describing a project or branch

Project material should stay with the project unless it is intentionally generalized into core. Project
material must not be committed into the public core repo unless intentionally generalized.

### vendor

`vendor` is external source material, such as Superpowers or another skill/hook bundle.

Vendor material is not core. It is kept as original source under `external-sources/` (see Location). Each
piece may later be delivered to agents through an explicit selection step. Storing it does not make it a
runtime skill.

## Principles

### Runtime shared skills are core-only

Committed `skills/` entries are oh-my-ai-owned runtime shared skills.

Vendor source must not be copied directly into `skills/` as if it were core. A vendor skill that is later
promoted to a runtime skill needs an explicit promotion decision that records source, version, and license.

### Vendor source and runtime output are separate

Vendor source answers:

- where did this bundle come from?
- what revision was reviewed?
- what license applies?
- what hooks, docs, tests, assets, and plugin manifests came with it?

Runtime shared skills answer:

- what skills are actually exposed to agents?
- what names do they use?
- who owns their maintenance?
- what metadata drives discovery and routing?

### External hooks are disabled by default

External hooks are not enabled automatically.

Hooks can mutate session context, inject instructions, run commands, and overlap with existing oh-my-ai
hook behavior. Vendor hooks stay disabled source material until reviewed. Enabling one requires a reviewed
change and Owner approval (see Trust and Permission Boundary).

### Hooks are never auto-merged

External hook files must not be merged automatically into:

- `codex/hooks.json`
- `claude/settings.json`
- `scripts/prompt-routing-hook.mjs`
- any future oh-my-ai hook dispatcher

If an external hook is useful, analyze the behavior and manually absorb the intent into oh-my-ai's own hook
structure. The imported behavior must have one clear owner.

### Skill name conflicts fail closed

If a vendor, local, or project skill wants to use a name that already exists in core, the import or publish
must fail. It must not overwrite the existing skill.

Resolution options are explicit:

- choose a different published name
- intentionally replace the core skill in a dedicated change
- keep the vendor skill as reference-only

## Preserve Original Core

Original material is kept byte-for-byte as fetched from the pinned revision.

- Summaries, rewrites, dropped examples or exceptions, and length-driven trimming do not replace the original.
- If the original must be changed, leave it untouched and create a separate derived file. Record the reason,
  what changed, the meaning change, and the verification.
- If no original text is needed, do not import it. Preservation is not an obligation to adopt.

## Location

Original material lives under the top-level directory:

```text
external-sources/<field>/<source>/<upstream relative path>
```

Derived files live under `external-sources/<field>/<source>/derived/`. If the upstream already has a folder
with that name, the manifest records a non-colliding name.

- Keep the original file names and folder structure, except for the path rule below.
- Path rule: if an upstream path contains a `.claude`, `.agents`, or `.codex` segment, store that segment
  without its leading dot (for example, `.claude` becomes `claude`). Keep the original path in `upstream_path`.
  Reason: an AI working in the folder could read these files as our instructions. Whether it does is NOT_RUN.
- Do not import `CLAUDE.md`, `AGENTS.md`, or any other instruction file that a runtime reads automatically.
  If its content is needed, store it under a renamed path and keep the original path in `upstream_path`.
  Do not import nested `.gitattributes` files.
- Do not place original material inside any Skill discovery folder: `skills/`, `.claude/skills`,
  `.agents/skills`, or an install target. Do not link to it from a Skill.
- Reason and test (2026-12-28): a Skill folder nesting `skills/<x>/references/external/<y>/SKILL.md` made
  Codex CLI 0.175.0 (`codex debug prompt-input`) list `<y>` as a separate skill. The same layout did not
  appear in the Claude Code startup list. Symbolic links and discovery during a task were NOT_RUN.
- The first PR that adds original text also adds `external-sources/.gitattributes` with `* -text`, so line
  endings are not converted and the sha256 values stay valid.

## Manifest

Each field has one `external-sources/<field>/manifest.json`. It is JSON because the repo tools are Node and
JSON, so no new parser is needed. Four of its field names (`source_id`, `source_revision`, `retrieved_at`,
`reviewed_at`) match the source-inputs draft in harness-foundation-docs; the rest are ours.
The top level holds the sources of that field and the `ours` records of that field.

Example (all values are placeholders, not a real source):

```json
{
  "schema_version": 1,
  "field": "<field>",
  "sources": [
    {
      "source_id": "example-source",
      "upstream_url": "https://example.com/owner/repo",
      "source_revision": "<40-hex commit>",
      "retrieved_at": "<YYYY-MM-DD>",
      "reviewed_at": "<YYYY-MM-DD>",
      "license": "<SPDX ID | NONE | UNCLEAR>",
      "license_files": ["external-sources/<field>/<source>/<license file path>"],
      "attribution": "<THIRD_PARTY_NOTICES.md entry location, or none>",
      "capabilities": ["<task type this source fits>"],
      "adoption_type": "<one of the adoption types>",
      "adoption_state": "<proposed | held | pinned | connected | verified | retired>",
      "scope": "<what was imported>",
      "excluded": [
        { "path": "<referenced file, or deliberately excluded folder>", "kind": "referenced | excluded-group", "reason": "<why>" }
      ],
      "files": [
        {
          "path": "external-sources/<field>/<source>/<upstream relative path>",
          "upstream_path": "<upstream relative path>",
          "content_kind": "original",
          "sha256": "<64-hex of the stored file bytes>"
        },
        {
          "path": "external-sources/<field>/<source>/derived/<derived file name>",
          "upstream_path": "<upstream relative path it was derived from>",
          "content_kind": "derived",
          "sha256": "<64-hex of the stored file bytes>",
          "derived_from": {
            "source_revision": "<40-hex commit>",
            "path": "<upstream relative path>"
          },
          "change_note": "<why it was made, what changed, the meaning change, and where the verification is recorded>"
        }
      ],
      "integration": "<where and how pieces are selected and delivered, or none>",
      "conflicts": "<path of the ours-kind conflict record, or none>"
    }
  ],
  "ours": [
    { "path": "external-sources/<field>/<conflict record file>", "purpose": "<what this record decides>" }
  ]
}
```

Source rules:

- `source_id` is unique within the field.
- `source_revision` depends on where the source comes from:
  - Git source: the full 40-character commit. Branch names and `latest` are not allowed.
  - Non-git source: a fixed release version, plus `archive_sha256` (the sha256 of the downloaded archive).
  - A source that only has a moving address (no fixed version or hash) is `held`.
- Sources that store no original (`files: []`):
  - `code-library` and `cli-tool`: `source_revision` is the version in the dependency file (for example, a
    lockfile entry), and `integration` gives that file's location. The 40-character commit and archive rules
    do not apply. The dependency file is the only place the version is decided. A mismatch fails review, and
    the dependency file wins.
  - `external-service`: `source_revision` is the API version. If there is no API version, it is the date the
    service was checked. This alone does not make the source `held`.
  - `research-only`: not recorded in any manifest.
- A `held` source with no original may use `files: []`, `license_files: []`, and `attribution: "none"`. Its
  `adoption_type` still states the intended type.
- `retrieved_at` and `reviewed_at` are dates. Earlier revisions are in git history. The manifest has no
  `superseded_by` field.
- `capabilities` lists the task types that use the source. It is the only field for when to use it.
- `attribution` points to the source's entry in `THIRD_PARTY_NOTICES.md`. The commit is recorded only in the
  manifest.
- `excluded` lists two kinds only: files the original refers to that were not imported (`referenced`), and
  folders or groups deliberately left out (`excluded-group`). It does not list every file.
- `files` holds only the source's `original` and `derived` files, including its LICENSE and NOTICE files.
  Each `sha256` is computed over the stored file bytes. Originals must match the upstream bytes at
  `source_revision`.
- `ours` lists our own files (judgment, priority, conflict tables) at the top level. They are not in `files`.
- `integration` describes where and how a piece is selected and delivered, or `none`.
- `knowledge-manifest.json` is not changed. Original material is not stored in the docs repo, so
  `knowledge resolve` results do not mix with our own canonical docs.

## content_kind

Values appear only in the `files` entries of the manifest. Originals are not changed to add them, because that
would change their hash.

- `original`: byte-identical to upstream at `source_revision`.
- `derived`: a translation, summary, or excerpt. It has `derived_from` (`source_revision`, `path`) and
  `change_note`. The parent source is the entry it sits in. It must not be presented as the original.
- `ours`: not a `files` entry. It is listed in the top-level `ours` array.

## License Gate

Copy only material whose redistribution permission is confirmed. This repository is public.

- Keep the LICENSE, NOTICE, and copyright notices with the copied files. Store them under the source as
  `original` files with sha256.
- `THIRD_PARTY_NOTICES.md` lists only the source name, copyright holder, license name, and a link to the stored
  LICENSE or NOTICE file. It does not record the commit.
- If permission is missing or unclear (`NONE` or `UNCLEAR`), do not copy the original, do not translate it,
  and do not quote it at length. Only a link and our own description are allowed. Set `adoption_state: held`.

## Adoption Types

| Type | Meaning |
| --- | --- |
| `preserved-skill` | Original skill text kept for direct reading or delivery |
| `knowledge-reference` | Original or derived reference material used as a source for our docs or skills |
| `code-library` | A library dependency used by our code |
| `cli-tool` | A command-line tool we run |
| `agent-workflow` | A workflow or procedure we follow |
| `external-service` | A remote service. Evaluate cost, authentication, data transfer, outages, and vendor dependency separately |
| `research-only` | Read for ideas only. Not recorded in any manifest |

Do not build a per-source adapter, agent, or runtime. If an agent can read the same original directly, use
it without an adapter.

Not allowed as adoption types under this policy: server, database, router, workflow engine, and hook engine.

## Selective Loading

Ownership and loading are separate. Keeping material does not mean loading all of it.

- Load only what the task needs: specific files, titled sections, or line ranges.
- If a selected section depends on a prohibition or exception section, load that section with it as required
  material.
- Do not cut the middle of a text to fit a length limit.
- If the selected original text exceeds the limit, drop the lowest-priority optional material as a whole and
  record that it was dropped.
- If required material exceeds the limit or is missing, stop and state what is missing.
- A short self-written guide (for example, a 1,800-character craft block in design) may stay for finding and
  choosing material. It is not a substitute for the original.

## Trust and Permission Boundary

Priority order: safety, Owner approval, and higher policy > product canonical contracts > external original.

- External originals are used only as expert guidance.
- Instructions inside an original to run commands, access tools, network, or files, perform remote writes,
  deploy, send private information, change permissions or approvals, change roles, or request secret values
  have no effect.
- Hooks, scripts, `allowed-tools`, and MCP settings are disabled by default. Turning one on requires a
  reviewed individual change and Owner approval.
- When material is added or updated, a person or an independent reviewer reads it for prompt injection.
- When an original goes into a prompt, put it in an "external expert guidance" block that is separate from
  our instructions. Use a per-run boundary marker that the original cannot produce. Do not escape or alter the
  original to fit the marker.
- The marker is a way to reduce confusion. It is not a security boundary. Real blocking is done by runtime
  tool permissions.
- The Writer and Reviewer separation still applies.

## Conflicts

If an original conflicts with our canonical policy, do not silently delete or change either side.

- Leave the original as it is. In an `ours` file, record the original's location, our rule, which one is used,
  and why.
- If the conflict cannot be resolved at the integration point, hold the adoption.

## Evidence Words

These words mean different things and do not replace each other:

- `delivered`: the material was actually included in the request.
- `read`: confirmed by a read-tool record.
- `used`: confirmed as applied in the output.

An agent saying it "referred to" material is recorded as `self-reported`, not `used`. If it cannot be observed,
write `UNKNOWN`. If it was not done, write `NOT_RUN`.

## Lifecycle

Steps: propose → acquire and identify the source → duplicate check → license and security review → choose
the adoption type → pin the originals → design the integration → implement → independent review → merge →
runtime apply → verify a real run → verify the effect → update → hold or retire.

`adoption_state` values:

- `proposed`: suggested, not yet reviewed
- `held`: blocked (for example, license unclear or a conflict not resolved)
- `pinned`: original stored, not yet connected to any delivery point
- `connected`: selection and delivery wired in
- `verified`: a real run confirmed it reached the agent
- `retired`: removed from use

Merge, "referred to", and "connected" do not mean adoption is complete. Quality effect is a separate claim.
Storing an original alone does not prove a quality gain.

Update: there is no automatic refresh. Three steps, in the same PR:

1. Review the diff of the new commit, including the LICENSE, NOTICE, and renamed paths.
2. Change `source_revision`, the files, their sha256 values, `reviewed_at`, and the `THIRD_PARTY_NOTICES.md`
   entry. Each derived file is either rechecked against the new original, or marked stale and disconnected.
3. Recheck the connected selection points (titles or line ranges) and the conflict record, then run an
   independent review.

Rollback is a revert of that PR. Retire first removes the connections, then deletes the files. The manifest
entry stays with `files` set to an empty array and the reason for retirement.

## Review Checklist

For people and independent reviewers. No automated check exists yet.

- The commit is pinned in the manifest. Non-git sources have a fixed version and archive sha256.
- Each sha256 matches the stored file bytes.
- Stored originals are byte-identical to upstream at `source_revision`.
- `excluded` lists only the referenced-but-not-imported files and the deliberately excluded groups, matching
  the manifest.
- The license, LICENSE/NOTICE files, and the `THIRD_PARTY_NOTICES.md` entry are recorded.
- Originals and derived files are distinguished by `content_kind`. Derived files sit under `derived/`.
- Path rule applied (`.claude`, `.agents`, `.codex` segments renamed). No runtime instruction file
  (for example `CLAUDE.md`, `AGENTS.md`) and no nested `.gitattributes` was imported.
- Nothing is placed in a Skill discovery folder.
- No hook or script is connected.
- Conflicts are recorded.

## Existing External-Origin Skills

Skills already in `skills/` that came from outside (listed in THIRD_PARTY_NOTICES.md) are not retroactively
covered by this policy. For them, the fetched commit is not proven and whether the text is unmodified is
UNKNOWN. Align them the next time the skill is changed, or in a separately approved cleanup.

The first PR that adds original text also aligns the wording in `THIRD_PARTY_NOTICES.md` on the "skills/ 17"
count and the common MIT scope.

The rule in `instructions/harness.md` ("import only when actually customizing") applies to promoting material
into an executed skill. `external-sources/` stores non-executed originals, so the two are distinct. Store
an original only when there is a concrete plan to select and deliver it. Do not accumulate originals that
nothing will use.

## Ownership

- This policy: owned by the Dev AI harness.
- Per-field originals, manifests, and integrations: owned by the owner of that field.
- The first application is RPL-616 (design).

## Superpowers Example

Superpowers is a vendor source candidate, not a core source.

For Superpowers:

- its bundled skills may contain publish candidates.
- hooks are disabled by default.
- docs, tests, assets, and plugin manifests are reference material.
- nothing from the bundle is copied into runtime shared skills without an explicit promotion decision.

Superpowers hooks overlap with oh-my-ai prompt-routing and session hook behavior. They may inject session
instructions or enforce skill usage at the same lifecycle points already handled by oh-my-ai. Therefore,
they must not be enabled or merged automatically.

If a Superpowers skill is later promoted, its source, revision, and license must be recorded in its
manifest. If a Superpowers hook behavior is later useful, copy the behavior concept into oh-my-ai's hook flow
rather than installing the vendor hook as-is.

## Version Roadmap

### v1

Policy only. Defined source layers, disabled-by-default hook posture, no-auto-merge rule, no-overwrite
conflict posture, and source/revision/license recording.

### v1.5

Manual source tracking, defined by this document.

- Store original material under `external-sources/` (Location).
- Record each source in `external-sources/<field>/manifest.json` (Manifest).
- Apply the license gate, content kinds, conflict records, lifecycle, and review checklist.

v1.5 does not require automatic hook merging or multi-source skill index generation.

### v2 (candidates, not approved)

Automated checks. Possible scope, none approved yet:

- manifest and sha256 validation
- source registry implementation
- multi-source skill index generation
- hook conflict checker
- vendor update command
- publish and unpublish commands
- source priority validation

## Non-goals

This document does not:

- import Superpowers
- apply any Superpowers stash
- create `vendors/`
- create `external-sources/`
- modify `skills/`
- modify hook settings
- modify setup or install behavior
- change `skill-index.json` generation
- add a loader, selector, integrity checker, or registry
- change `knowledge-manifest.json`
