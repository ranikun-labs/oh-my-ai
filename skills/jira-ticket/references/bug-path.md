# §8.3-X 버그 경로 상세 (E.3)

이 파일은 SKILL.md의 해당 절 상세다. 승인·중단 조건은 SKILL.md가 우선한다.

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
