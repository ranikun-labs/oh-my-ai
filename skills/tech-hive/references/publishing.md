# Knowledge publication procedure

## Resolve and prepare
- Obtain the knowledge hub, catalog, detail parent, authoring guide and F1 template from the authorized private profile or currently supplied workspace context. They are runtime bindings, not public skill configuration. If absent, do not guess addresses/IDs/fields. Read actual guide and template before drafting; verify access and target identity.
- Reuse the initial research's verified catalog and detail matches, guide/template and accumulated context; refresh the affected records and version before publication. Match canonical source URL, aliases, technology and purpose. Select existing update, new independent detail, catalog-only, or no write. Uncertain or incomplete matches remain read-only. Reuse existing page for the same topic. Do not create additional templates, databases or replace a failed lookup with a new page.
- Synthesize verified primary sources, mechanism, relevant examples, comparison, constraints and accumulated adoption/user feedback. Keep the catalog concise; detail starts with what/why/now/evidence/next action. Distinguish knowledge maturity from adoption verdict; no fake tests, scores, versions or approval. Preserve accepted decisions and link Jira/Git rather than promoting research into canonical contract.
- Reuse the exact target/delta and source/record version shown during adoption or research when available. A direct explicit instruction naming the exact target and content, clear approval of that exact displayed proposal (including a subsequent unambiguous register request), or an already-valid approval covering the same scope satisfies the user-approval part of the existing contract. Do not request identical approval again if it still matches. A general skill invocation, keyword match, quoted request or ambiguous assent does not authorize writes. If content, target, source facts, version, permission or scope changed or is uncertain, show the revised proposal or blocker. Preserve all existing work-record-sync and connector gates, including exact full-body approval where applicable; a compact scope alone cannot authorize unsupported full-body replacement.

## Preserve the approved original (RPL-196)
- General rule: `docs/harness/communication-spec.md` §8 (산출물 충실도). F1 is a fast first screen, not a reason to shorten detail. When the Owner approved a detailed research draft, publish it without trimming or re-summarising. Keep per-technology explanations, comparison matrices, official quotes, diagrams, formulas, code, UI examples, numbers with units, trade-offs and verification conditions.
- If Confluence cannot render the original visual form, use a supported diagram, table, attachment or static screen that keeps the same meaning and readability; never drop the content.
- Before a detail write, save the approved draft to a local file and register it: `node scripts/tech-hive-publish-check.mjs register --original <file> (--content-id <id> | --parent-id <id> --title <new page title>)`. Then compare the exact body to be sent: `node scripts/tech-hive-publish-check.mjs check --draft <body-file> --original <file>`. In Claude the managed PreToolUse hook repeats this check and denies a registered Tech Hive write, or one whose page or parent ID is listed in the personal `~/.config/oh-my-ai/tech-hive.json` (`target_ids`) or `OH_MY_AI_TECH_HIVE_TARGET_IDS`, when it fails; checker errors fail open. Codex has no hook enforcement: run `check` manually (known gap).
- The check compares content units (headings, table cells, diagram labels, formulas, code, UI blocks, numbers, links, prose sentences), not section presence. Report the result in three groups: actual omission, format-only change, rendering unverified. Restore omissions instead of overriding the gate. After the write, run the same `check` against the read-back stored body; Confluence rendering stays NOT_RUN until viewed.
- Jira keeps only the compact title, goal, scope, acceptance and a link to the detailed research; do not copy the research body into Jira.

## Visual assets on any Confluence page (RPL-684)
- Scope: any Confluence publication with figures, such as Tech Hive research, design drafts, product screens or architecture. A document without visuals keeps the existing Markdown or Confluence HTML path; never add figures to force a format.
- Renderers only: use the existing browser screenshot or Mermaid renderer. Do not use an image-generation model. Keep each HTML source as one file with its styles and fonts inlined: no relative CSS, script, image or font reference (`#` and `data:` are fine).
- Order: prepare files, then create the approved page or use the existing page ID, then run the command that `createConfluenceAttachment` returns in the approved shell, then record the media ID from the upload response in the manifest, then `updateConfluenceContent` to place each figure and its source card in the body, then re-read the attachment list and the stored body, then download and compare hashes, then view the PDF or web page, then run `node scripts/tech-hive-publish-check.mjs visual --manifest <json> [--attachments <json>] [--body <file>] [--downloads <dir>] [--render <json>] [--json]`.
- Before upload, run `visual` once with only the manifest: the prepare step shows whether each file is ready. Media IDs may be absent until the upload response gives them; a file without one is NOT_RUN in the body step, so COMPLETE is impossible until it is recorded.
- Body input: pass the `getConfluenceContent` response JSON (`data.body.value`, `data.id`, `data.metadata.version.createdAt`). If the edit time is missing or unreadable, no render observation counts as evidence for the current body: the render step is NOT_RUN, the verdict is PARTIAL, `pdf 화면 확인`/`web 화면 확인` cannot be PASS, and the advice asks for the JSON as `--body`. A render observed before `createdAt` is likewise NOT_RUN.
- Render observations: each `observations` item has `surface` (`pdf` or `web`), `observed_at`, `visible` and optional `not_visible` (file names; the same name cannot be in both lists of one observation, else exit 2). Per figure the latest explicit record on a surface wins; at the same time `not_visible` wins. PDF and web are never mixed: a figure passes when one surface shows all figures; otherwise the surface with most confirmed figures is used (tie: pdf), and figures without a record there stay NOT_RUN. A figure explicitly not visible on any surface is FAIL. `pdf_check` and `web_screen_check` each give PASS (all figures visible), FAIL (a figure explicitly not visible) or NOT_RUN.
- Body links: a source file is body PASS only through its media card (media ID plus `contentId-<id>`) or a real `<a href>` to this page's attachment (`/wiki/download/attachments/<id>/<file name>`, relative or `https://*.atlassian.net`). A file name written only as text is FAIL. Links in HTML comments, empty link text, other pages or files, and other hosts do not count.
- COMPLETE prints the scope line: the file, attachment, body and download checks plus one PDF or web screen; other browsers and other account permissions are not checked (`scope` in JSON).
- A figure that exists only as a local path (`![x](fig.png)`, `<img src="./fig.png">`, `data:` image) is not published. Replace it with an attached figure, or with `[시각 자료 첨부 예정: <file name>]` while the page waits for its attachment. `check` accepts the marker as "first attach" (render unverified). `visual` fails while it remains, so the marker must be replaced before COMPLETE.
- Resume advice is per file: attach NOT_RUN means list the attachments again and do not upload again; a duplicate name needs a person to check; a missing or different upload needs an upload now.
- Secrets and privacy: the upload or download command, its address and any auth data stay out of files, logs, Jira, Confluence and Git. Check the space permission and the attachment visibility before upload. Do not move private material to a public place.
- Re-uploading the same name makes a new version with a new media ID. Update the body and re-check download and render for that file.
- Partial failure: keep the page ID, do not create a new page, and re-run only the steps and files named in `resume`. If a response is unclear, re-read the attachment list before resending. The ledger for page, catalog and Jira links (RPL-197) is unchanged.
- COMPLETE only when `visual` exits 0. Its output always prints `web 화면 확인` and `다른 계정 권한 확인: NOT_RUN`. Without Node, check the same items by hand: mark the checker NOT_RUN and the final status UNVERIFIED.
- Runtime support:

| Runtime | Upload, body, download, PDF view | Logged-in web view |
| --- | --- | --- |
| Claude Code Cloud | Confirmed in the 2026-12-30 PoC | NOT_RUN |
| Claude Code Local | UNKNOWN | UNKNOWN |
| Codex | UNKNOWN | UNKNOWN |
| ChatGPT Web or any runtime without a shell | Shell upload not supported (the command cannot run); connector-native attachment UNKNOWN | NOT_RUN |

  For an unsupported or unknown runtime, return the draft and the file list, then stop.

## Mutate only if permitted
- Check actual connected capabilities for page/catalog reads and intended writes, current permissions and concurrency/version tokens. Follow connector authoring guidance. For existing pages use `../../work-record-sync/SKILL.md` from this reference directory via authorized source resolution, retaining its scoped approval/readback rules. Do not bypass the creation workflow for new records. No global permission or preapproved tool grant is added by this skill.
- Reread before mutation; if version/identity/approved content materially changes, stop and reconcile. Preserve unrelated body, fields, views, and existing formatting. Use conditional updates when supported. If the connector lacks a safe update or required workflow, return a draft with the exact blocker.
- For an authorized new detail, create it once under the verified parent and read it back before linking the catalog. For existing detail, update only the authorized delta and read it back. Append or update only the verified catalog entry and fields; do not replace the entire catalog or alter schema/view settings. Catalog-only requests do not force detail creation.
- If a write response is ambiguous, do not retry blindly; reread by exact ID or canonical identity. If a detail write succeeds but catalog linkage fails, preserve the detail ID and current version, report PARTIAL, and resume only the missing authorized link after rechecking duplicates. If catalog verification is inaccessible, report UNVERIFIED. No automatic rollback, deletion, or duplicate creation.

## Resume a new-detail publication (RPL-197)

Use the Node 22.13+ ledger on the actual connector path, from the repository root. Start before registering the approved draft. Bind the site-qualified Space, verified canonical source URL and only the authorized link targets. Supply the same targets to resume. The title is `TH-<full SHA-256 of normalized canonical URL>`. Fragments are dropped, query parameters are retained. Use the returned title verbatim for registration, creation and lookup across devices. Keep the human-readable technology name in the detail body. For pre-existing differently titled details and catalog-only edits, keep the existing update procedure above.

```sh
ledger() { node scripts/tech-hive-publish-ledger.mjs "$@" --space "$CLOUD_ID/$SPACE_ID" --source "$CANONICAL_URL"; }
ledger begin --catalog "$CATALOG_ID" --issue "$EXISTING_ISSUE_KEY"
ledger plan
ledger prepare --step detail --lookup "$(cat detail-before.json)"
# Send exactly one approved create only if exit 0 AND action is "write".
# Use the returned title. Keep the ticket for a definitive no-write rejection.
ledger observe --step detail --lookup "$(cat detail-after.json)"
ledger prepare --step catalog --lookup "$(cat catalog-before.json)"
# If permitted, write only the approved entry. Then verify its stored link.
ledger observe --step catalog --lookup "$(cat catalog-after.json)"
ledger prepare --step jira_link --lookup "$(cat jira-before.json)"
# If permitted, link the verified existing issue, then read back that exact link.
ledger observe --step jira_link --lookup "$(cat jira-after.json)"
ledger report --lookup "$(jq -n --slurpfile d detail-final.json --slurpfile c catalog-final.json --slurpfile j jira-final.json \
  '{detail:$d[0], catalog:$c[0], jira_link:$j[0]}')"
```

- If Node 22.13+ cannot run, use the connector-only variant below instead of this ledger path.
- Each JSON file represents a **fresh connector read** for that command. Bind the query to the step's current `key` from `plan` before reading. Supply `{"key":"<query key>","complete":true,"ids":["<stored ID>"],"basis":"unknown"}`. For detail, enumerate the exact title across the entire specified Space, all result pages and relevant page types. Verify canonical identity, parent and approved body before accepting a singleton. For catalog and Jira, enumerate exact entries/links to the pinned detail on the approved target. Use distinct stable entry/link identities to expose duplicate rows. If the connector cannot distinguish them, visibility is incomplete, content differs, or pagination/readback fails, pass `complete:false` or `null`. Supply an empty list only for a verified absence.
- A singleton is conclusive with `basis:"server-unique"` only when the target enforces uniqueness for that operation. Use `"single-publisher"` only with evidence that this one retained ledger accounts for **every** possible write to that identity, including in-flight requests. The ledger remembers if a person authorized an overlapping retry. A singleton after that retry stays UNVERIFIED under single-publisher evidence. For independent devices or an unknown writer history use `"unknown"` unless server enforcement is established. Permission to retry supplies no evidence of uniqueness. Keep supporting evidence with the readback. The CLI trusts the operator's connector observations. 거짓 DONE은 막지만 서버 고유성이 확인되기 전에는 중복 게시가 가능하므로, 출처 하나당 게시자는 하나로 운영한다.
- On a title-exists rejection, immediately look up the exact title and `observe` the result. On timeout or lost receipt, stop with UNVERIFIED. A human-requested lookup yielding one verified match reuses its ID. A human-approved repeat requires a fresh, complete empty lookup and `prepare --step detail --retry-approved --lookup "$(cat detail-retry.json)"`. Apply the same rules to missing catalog/Jira links. A definite no-effect failure uses `ledger rejected --step catalog --ticket "$TICKET"`. Never classify a generic 400, timeout or conflict as a definite no-write failure. Repeat only failed or explicitly approved steps. Stop at DUPLICATE for human reconciliation, preserve the first confirmed ID and the connector evidence.
- `plan` shows last observations. For the final report, supply a fresh lookup keyed by each selected step. Exit 0 requires every lookup to return exactly its previously pinned ID. Other report exits are PARTIAL 3, FAILED 4, NOT_STARTED 5, UNVERIFIED 6 and DUPLICATE 7. Invalid commands or unreadable ledgers stop with exit 2. Keep the private XDG state directory on a local filesystem. A v1 ledger for the source requires manual reconciliation.

## Runtime without Node (connector-only variant, RPL-428)
Owner decision 2026-12-08: approved research may publish through the connector alone when Node 22.13+ cannot run. This is an alternate runtime path, not an exception. Approval, target, binding, permission and single-publisher rules are unchanged. Missing Node is not a connector or target outage.

Runtime order:
1. Local Node: run `register`, `check` and the ledger exactly as in the default path.
2. Remote `tech_hive_check_draft`: use only when it is actually reachable in this runtime. Run it before and after the write. Record each verdict exactly as returned. Do not assume reachability.
3. Connector-only: this variant, when neither 1 nor 2 can run.

Connector-only steps:
1. Gate: verify approval, exact target and bindings as in "Mutate only if permitted". Save the approved original to a local file so it can be compared later. No `register` is run, so no hook or ledger state is recorded.
   - Node evidence is required first: run `node --version` and record its output, or the exact error. Without this evidence the variant must not be used. If Node 22.13+ runs, use the default ledger path instead, even when the connector is available.
2. Duplicate search before any write. It must be complete:
   - Exact title `TH-<full SHA-256 of normalized canonical URL>`, using the same normalization as the ledger (fragments dropped, query parameters kept).
   - Source URL match across the specified Space and relevant page types.
   - Read every result page. Incomplete pagination, or completeness that cannot be established, means UNVERIFIED: stop. Only a complete empty result is a verified absence.
   - Any match means BLOCK (DUPLICATE) for human reconciliation. Do not create.
3. Pre-create unit comparison: compare the outgoing body by hand against the approved original, unit by unit (headings, table cells, numbers with units, links, code, formulas, diagram labels, prose sentences). Any omission means do not create. Report the omission and stop.
4. Create once, and only after a verified absence, a passing unit comparison and an approved exact body.
5. Ambiguous, timed-out or lost response: never retry. Re-read by exact title, then by page ID if known. If a create is rejected with "title already exists", or any create response indicates an existing page, treat it as a possible concurrent publisher: stop as DUPLICATE/UNVERIFIED. Do not treat it as existing-page state, and do not link the catalog to that page. If identity still cannot be verified, stop as UNVERIFIED.
6. Readback: read the stored body and compare content units (headings, table cells, numbers with units, links, code, formulas, diagram labels, prose sentences) against the approved original. This manual comparison is not the checker. Report omission, format-only change and rendering unverified separately. Restore an omission only through a further approved update of the same page, after re-reading. Never mark it as done silently.
7. Catalog/DB link: exactly one catalog row must link the page ID. Zero or multiple rows give PARTIAL with the page ID and row IDs preserved. Do not auto-delete, roll back or create a second page. Resume only the missing link after rerunning the duplicate search. An inaccessible catalog gives UNVERIFIED.

Required report fields for the remote-check and connector-only paths:
- Node evidence: the `node --version` output or its error. Without it, this variant is not used.
- Checker: NOT_RUN when no remote checker ran. If the remote checker ran, record its verdict before and after the write exactly as returned.
- Ledger: UNVERIFIED. Without Node there is no ledger evidence, and a singleton is not conclusive without server-unique evidence. Never PASS.
- Hook enforcement: NOT_RUN when Node is absent, because the managed PreToolUse hook needs Node.
- Render: NOT_RUN until viewed. Never PASS.
- Unit comparison: the three groups above, from a manual comparison.
- Final status: UNVERIFIED even when the create and readback succeed, because the ledger is UNVERIFIED. Never DONE.

Still BLOCK in every runtime: a checker BLOCK when it runs, any duplicate, a pre-create unit omission, permission or storage error, an incomplete search, or an unresolved ambiguous write. In the remote-check and connector-only runtimes, a create rejected as "title already exists" or any existing-page response is also BLOCK (DUPLICATE/UNVERIFIED). The default ledger path handles a title-exists rejection by the exact-title lookup rule above. The single-publisher-per-source rule still applies.

## Readback and reporting
Verify exact stored page ID, title, parent, body/delta, catalog entry identity, detail link, and unchanged unrelated fields where observable. Distinguish connector receipt, persisted readback and rendered UI validation. Record the actual source and verification time. Report NOT_RUN for rendering or E2E not executed. No fabricated Jira key, document link, or implementation status.
