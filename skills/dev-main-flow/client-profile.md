# Dev Main Flow Client Readiness Profile

This is a source-evidence snapshot of Codex Local and Codex Cloud readiness. It does not establish client compatibility or registration, configure a client, or prove that a client can discover or invoke the Skill. Use the existing `find-skills` workflow and the pinned official references below for future discovery or export work; do not add a registry or installer here.

## Verified Source

- Canonical repository: `ranikun-labs/oh-my-ai`, default branch `master`, verified at commit [`bc307f07939ab5f676e30cbbeae983f07eeb8a10`](https://github.com/ranikun-labs/oh-my-ai/commit/bc307f07939ab5f676e30cbbeae983f07eeb8a10), tree `a9077a0f8f0a13f5d1fd0a00a61ab0da105f4eba`.
- `skills/dev-main-flow/SKILL.md` is present at blob `a76e92fb8757d08b4d256e945f5d6076041e8e41`; its frontmatter no longer sets `disable-model-invocation` (Claude may propose it; the user can still type it).
- `skills/dev-main-flow/agents/openai.yaml` is present at blob `de84c46575a1f85d1a34339b55291babab9d637a`; its policy is `allow_implicit_invocation: false` (Owner-approved 2026-12-02: Codex must not invoke this Skill implicitly; a long run starts only on explicit invocation). The earlier `true` value (set in `d1f9b60`) is superseded.
- `.agents/skills/dev-main-flow` is a tracked repository symlink to `../../skills/dev-main-flow` (blob `58c5312d31d6f085f533c59ac5bc2ad6d3f5be19`). A repo-local discovery link is source evidence only; it does not establish a user-machine installation or call.

## Client Readiness Matrix

| Surface | Verified evidence | State | Claim limit and next validation |
|---|---|---|---|
| Codex Local repository source | The master snapshot contains the Skill, the `agents/openai.yaml` policy, and the repo-local `.agents/skills` symlink. | `SOURCE_PRESENT`; explicit-only policy declared | This does not prove the user's checkout, installed profile, client catalog, or invocation. On the target machine, inspect its actual source/discovery path and compare the loaded revision before testing an explicit call and read-only controls. |
| Codex Local user-machine installation and call | No user-machine profile or live Codex UI was inspected. | `NOT_RUN/UNKNOWN` | Do not claim installed, discovered, or invoked. Verify only in the actual target environment under its existing install and approval gates. |
| Codex Cloud discovery and invocation | In this run, `/workspace` is not a Git repository and has no `.agents/skills` directory. No Cloud catalog, Source root, or loaded version was observed. | `UNKNOWN/NOT_VERIFIED` | The `/workspace` observation applies only to this environment and does not prove Cloud is unsupported. Identify the actual Cloud runtime and inspect its supported catalog/source reader and loaded revision before making a client claim. |
| OpenAI Skill frontmatter compatibility | At the pinned OpenAI Creator revision, the official validator allows top-level `name`, `description`, `license`, `allowed-tools`, and `metadata`; `disable-model-invocation` is outside that set. | `COMPATIBILITY_WARNING` | This is a format warning, not proof that a picker or client failed because of this key. Preserve the canonical Claude-facing flag. Do not run the downloaded validator or claim its PASS without separately approved, pinned local validation. |
| F4 execution / F1 checker readiness | The verified master tree at pinned commit `bc307f07939ab5f676e30cbbeae983f07eeb8a10` does not contain the canonical `adaptive-goal-closure` Skill Source; the existing F4 playbook/runtime contracts remain present. It contains `skills/engineering-communication-ko/SKILL.md` and `scripts/f1-report-advisory.mjs`. | Canonical `adaptive-goal-closure` Skill Source `ABSENT`; existing F4 playbook/runtime contracts `PRESENT`; full F4 `NOT_SELF_CONTAINED`, execution `BLOCKED/NOT_RUN`. F1 checker Source `PRESENT`; client installation, discovery, loaded-root, and runtime use `UNKNOWN/NOT_VERIFIED`. | This is Source inventory only. Do not claim the target client loaded or ran the F1 checker, an F1 PASS, or full F4 readiness; do not bundle unmerged dependency PRs. |

## Client Boundaries

- Claude's Skill Source no longer sets `disable-model-invocation`. Do not restore it to match this descriptor; the Claude and Codex invocation policies are set separately.
- The OpenAI/Codex descriptor's `policy.allow_implicit_invocation` is `false` for this Skill. Recorded decision: Owner-approved on 2026-12-02 (Owner, via the order session): Codex must NOT implicitly invoke `dev-main-flow`, and long runs are explicit-only. Do not change it without a new separate approved decision; `senior`, `f1` and `batch-report` keep `false` (proposal only).
- Do not infer that one client's metadata controls another client's loader or invocation policy. The Skill frontmatter, repo-local link, and descriptor express Source intent; they are not evidence of installation, registration, client enforcement, or a successful call.
- Do not infer Codex Local or Codex Cloud UI behavior from another client's Skill-selection flow. The target UI and invocation affordances remain unverified.

## Pinned Official References

The compatibility notes above use these pinned official references:

- [OpenAI Creator validator at pinned commit `49f948faa9258a0c61caceaf225e179651397431`](https://github.com/openai/skills/blob/49f948faa9258a0c61caceaf225e179651397431/skills/.system/skill-creator/scripts/quick_validate.py), file blob `0547b4041a5f58fa19892079a114a1df98286406`. Read-only inspection only; not executed.
- [OpenAI Creator guidance at the same pinned commit](https://github.com/openai/skills/blob/49f948faa9258a0c61caceaf225e179651397431/skills/.system/skill-creator/SKILL.md), file blob `72bc0b97e7a6476254a9d5c424c9971748402ec3`. It says `name` and `description` determine when a Skill is used and advises against extra frontmatter fields.
- [Agent Skills format specification at pinned commit `83021e2be457a9b6679148719c1f6074f0ad975e`](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/specification.mdx), file blob `d9a2db099d905da8b879a5c6f996728073985279`. The standard frontmatter does not list `disable-model-invocation`; its `metadata` map is for string values.

## Next Validation

1. Identify the exact client, mode and supported Source/catalog reader. Preserve the snapshot above as historical evidence; obtain the currently approved canonical revision for the next check rather than assuming this snapshot or a default branch is the client's installed Source.
2. Inspect the client-reported loaded Source path and revision when the client exposes them. Compare that file with the intended canonical Skill and descriptor. A matching disk file is Source evidence; without a client loading observation, record actual loading as `UNKNOWN`. A supported source reader can establish `MANUAL_READ_APPLY`, not Native loading.
3. Use the existing [find-skills workflow](../find-skills/SKILL.md) for discovery and the pinned official Creator/specification references above for compatible authoring and validation. Record the exact tooling revision, applicable client profile and actual validation result. This procedure itself does not authorize downloading, executing or installing tooling, and a format-validator result is not discovery evidence. Preserve both explicit-only policies; do not remove the canonical Claude flag to silence a client-format warning.
4. In each confirmed client, observe catalog discovery separately from an explicit read-only `$dev-main-flow` status call and quoted/status controls. Retain the tested Source revision and actual result for each observation; a source reader, descriptor, generated link or previous session's success cannot substitute for a Native call in this client.
5. Resolve F4 and F1 checker dependencies through that same client or an approved source reader and record their revisions before claiming full workflow readiness. If only manual use is proven, use that approved subset and label it accordingly. Installation, invocation and end-to-end usability remain separate results. Use the [operations verification reference](../../docs/dev-ai-operations-verification.md) for the resulting behavior checks.

No client installation, UI upload, marketplace publication, Native invocation, or remote Source change was performed for this profile.
