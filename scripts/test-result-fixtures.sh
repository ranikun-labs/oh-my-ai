#!/usr/bin/env bash
set -euo pipefail

REPO="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$REPO"

VALIDATOR="$REPO/scripts/validate-result-basic.mjs"
FIXTURE_ROOT="fixtures/result"

cleanup_dirs=()
cleanup() {
  local d
  for d in "${cleanup_dirs[@]:-}"; do
    case "$d" in
      */oh-my-ai-result-fixture.*)
        if [ -d "$d" ]; then
          rm -rf -- "$d" || continue
        fi
        ;;
    esac
  done
  return 0
}
trap cleanup EXIT

fail() {
  echo "fixture failure: $*" >&2
  exit 1
}

require_file() {
  [ -f "$1" ] || fail "missing file: $1"
}

# Call directly so the EXIT trap sees each registered directory.
sandbox() {
  local dir
  dir="$(mktemp -d "${TMPDIR:-/tmp}/oh-my-ai-result-fixture.XXXXXX")"
  cleanup_dirs+=("$dir")
  printf -v "$1" '%s' "$dir"
}

expect_valid() {
  local file="$1" label="$2"
  if ! node "$VALIDATOR" "$file" >/dev/null 2>&1; then
    node "$VALIDATOR" "$file" || true
    fail "$label: expected valid, validator rejected it"
  fi
}

expect_invalid() {
  local file="$1" label="$2" expect_substring="$3"
  local out
  if out="$(node "$VALIDATOR" "$file" 2>&1)"; then
    fail "$label: expected invalid, validator accepted it"
  fi
  case "$out" in
    *"$expect_substring"*) ;;
    *) fail "$label: expected error containing '$expect_substring', got: $out" ;;
  esac
}

mutate_result() {
  local src="$1" out="$2" find_str="$3" replace_str="$4"
  node -e '
    const fs = require("fs");
    const [src, out, findStr, replaceStr] = process.argv.slice(1);
    const text = fs.readFileSync(src, "utf8");
    if (!text.includes(findStr)) { console.error("mutate_result: find string not present: " + findStr); process.exit(1); }
    fs.writeFileSync(out, text.split(findStr).join(replaceStr));
  ' "$src" "$out" "$find_str" "$replace_str"
}

expect_unfilled_metadata() {
  local src="$1" out="$2" field="$3" old_value="$4" replacement="$5" label="$6"
  mutate_result "$src" "$out" "- \`$field\`: \`$old_value\`" "- \`$field\`: \`$replacement\`"
  expect_invalid "$out" "$label" "Contract Metadata has unfilled required field: $field"
}

expect_none_metadata_compatible() {
  local src="$1" out="$2" field="$3" old_value="$4" label="$5"
  mutate_result "$src" "$out" "- \`$field\`: \`$old_value\`" "- \`$field\`: \`None\`"
  expect_valid "$out" "$label"
}

has_exact_files_read_changed_headings() {
  local file="$1"
  local files_read_count files_changed_count heading_count
  files_read_count="$(grep -c '^## Files Read$' "$file" || true)"
  files_changed_count="$(grep -c '^## Files Changed$' "$file" || true)"
  heading_count=$((files_read_count + files_changed_count))

  [ "$files_read_count" = "1" ] &&
    [ "$files_changed_count" = "1" ] &&
    [ "$heading_count" = "2" ]
}

# --- 1. Validation Performed ------------------------------------------------

fx_validation_performed() {
  expect_valid "$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md" "Validation-Performed-positive"

  local d out
  sandbox d
  out="$d/bad.md"
  mutate_result "$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md" "$out" \
    "- \`bash -n README.md\` is not applicable to Markdown; visually diffed the single-line change against the surrounding install steps." \
    "- \`None\`"
  expect_invalid "$out" "Validation-Performed-negative" "requires at least one entry under Validation Performed"
  echo "passed: FX-RS-validation-performed"
}

# --- 1b. Validation Performed structure-only lines are not evidence ---------

fx_validation_structure_only() {
  local src="$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md"
  local bullet="- \`bash -n README.md\` is not applicable to Markdown; visually diffed the single-line change against the surrounding install steps."
  local d out name

  # Titled link reference definitions and empty multi-line <div> wrappers carry no validation content.
  for name in linkref-titled linkref-single-quoted div-multiline-blank div-multiline-tight; do
    case "$name" in
      linkref-titled) repl='[x]: https://example.com "title"' ;;
      linkref-single-quoted) repl="[x]: https://example.com 'title'" ;;
      div-multiline-blank) repl=$'<div>\n\n</div>' ;;
      div-multiline-tight) repl=$'<div>\n</div>' ;;
    esac
    sandbox d
    out="$d/$name.md"
    mutate_result "$src" "$out" "$bullet" "$repl"
    expect_invalid "$out" "Validation-Structure-only-$name" "requires at least one entry under Validation Performed"
  done

  # Structure-only HTML (void elements, empty table cells and sections, empty containers) is never evidence.
  for name in hr-after-empty-div void-hr void-br empty-table empty-table-sections nested-empty-div; do
    case "$name" in
      hr-after-empty-div) repl=$'<div></div>\n<hr>' ;;
      void-hr) repl='<hr>' ;;
      void-br) repl='<br>' ;;
      empty-table) repl='<table><tr><td></td></tr></table>' ;;
      empty-table-sections) repl='<table><thead><tr><th></th></tr></thead><tbody><tr><td></td></tr></tbody></table>' ;;
      nested-empty-div) repl='<div><div></div></div>' ;;
    esac
    sandbox d
    out="$d/$name.md"
    mutate_result "$src" "$out" "$bullet" "$repl"
    expect_invalid "$out" "Validation-Structure-only-$name" "requires at least one entry under Validation Performed"
  done

  # Positive controls: real validation text is still evidence, with or without a single-line wrapper.
  sandbox d
  out="$d/table-evidence.md"
  mutate_result "$src" "$out" "$bullet" '<table><tr><td>15 passed</td></tr></table>'
  expect_valid "$out" "Validation-Structure-positive-table-evidence"
  sandbox d
  out="$d/table-mixed-evidence.md"
  mutate_result "$src" "$out" "$bullet" '<table><tr><td></td><td>15 passed</td></tr></table>'
  expect_valid "$out" "Validation-Structure-positive-table-mixed-evidence"
  sandbox d
  out="$d/plain-evidence.md"
  mutate_result "$src" "$out" "$bullet" "Tests passed: 15 fixtures"
  expect_valid "$out" "Validation-Structure-positive-plain-evidence"
  sandbox d
  out="$d/wrapped-evidence.md"
  mutate_result "$src" "$out" "$bullet" "<div>Tests passed: 15 fixtures</div>"
  expect_valid "$out" "Validation-Structure-positive-wrapped-evidence"
  echo "passed: FX-RS-validation-structure-only"
}

# --- 1c. Validation Performed invisible decoded content is not evidence -----

# Whitespace and format characters decode to nothing visible.
fx_validation_invisible_decoded() {
  local src="$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md"
  local bullet="- \`bash -n README.md\` is not applicable to Markdown; visually diffed the single-line change against the surrounding install steps."
  local d out name repl

  for name in hex-space-entity decimal-zwsp-entity literal-zwsp zwnj-name named-zwsp-entity named-nbsp-entity; do
    case "$name" in
      hex-space-entity) repl='- &#x2003;' ;;
      decimal-zwsp-entity) repl='- &#8203;' ;;
      literal-zwsp) repl=$'- \xe2\x80\x8b' ;; # UTF-8 bytes of U+200B, independent of the shell locale
      zwnj-name) repl='- &zwnj;' ;;
      named-zwsp-entity) repl='- &ZeroWidthSpace;' ;;
      named-nbsp-entity) repl='- &nbsp;' ;;
    esac
    sandbox d
    out="$d/$name.md"
    mutate_result "$src" "$out" "$bullet" "$repl"
    expect_invalid "$out" "Validation-Invisible-decoded-$name" "requires at least one entry under Validation Performed"
  done

  # Positive controls: visible text, including an escaped autolink, is still evidence.
  sandbox d
  out="$d/escaped-autolink.md"
  mutate_result "$src" "$out" "$bullet" '- &lt;https://example.com/x&gt;'
  expect_valid "$out" "Validation-Invisible-decoded-positive-escaped-autolink"
  # An unknown named entity stays literal text (not rejected); a known entity decodes to a visible symbol.
  sandbox d
  out="$d/unknown-named-entity.md"
  mutate_result "$src" "$out" "$bullet" '- &foobar;'
  expect_valid "$out" "Validation-Invisible-decoded-positive-unknown-named-entity"
  sandbox d
  out="$d/check-entity.md"
  mutate_result "$src" "$out" "$bullet" '- &check;'
  expect_valid "$out" "Validation-Invisible-decoded-positive-check-entity"
  echo "passed: FX-RS-validation-invisible-decoded"
}

# --- 1d. Validation Performed counts only visible text (RPL-219) -----------

# Hidden elements, HTML attribute values, comments with blank lines, and empty <pre> blocks are not evidence.
fx_validation_visible_only() {
  local src="$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md"
  local bullet="- \`bash -n README.md\` is not applicable to Markdown; visually diffed the single-line change against the surrounding install steps."
  local d out name repl

  for name in hidden-span display-none-div empty-pre-br comment-blank-line-only attribute-only; do
    case "$name" in
      hidden-span) repl='- <span hidden>15 passed</span>' ;;
      display-none-div) repl='<div style="display:none">15 passed</div>' ;;
      empty-pre-br) repl=$'<pre><br></pre>' ;;
      comment-blank-line-only) repl=$'<div>\n<!--\n\n15 passed\n-->\n</div>' ;;
      attribute-only) repl='<span title="15 passed"></span>' ;;
    esac
    sandbox d
    out="$d/$name.md"
    mutate_result "$src" "$out" "$bullet" "$repl"
    expect_invalid "$out" "Validation-Visible-only-$name" "requires at least one entry under Validation Performed"
  done

  # Positive controls: visible text next to hidden text, and text after a multi-line comment, still counts.
  sandbox d
  out="$d/visible-beside-hidden.md"
  mutate_result "$src" "$out" "$bullet" '- 15 passed <span hidden>PASS 99/99</span>'
  expect_valid "$out" "Validation-Visible-only-positive-visible-beside-hidden"
  sandbox d
  out="$d/text-after-comment-div.md"
  mutate_result "$src" "$out" "$bullet" $'<div>\n15 passed <!-- note -->\nmore visible\n</div>'
  expect_valid "$out" "Validation-Visible-only-positive-text-after-comment"
  echo "passed: FX-RS-validation-visible-only"
}

# --- 2. Validation Not Performed --------------------------------------------

fx_validation_not_performed() {
  expect_valid "$FIXTURE_ROOT/FX-RS-good-partial-validation-not-performed.md" "Validation-Not-Performed-positive"

  local d out
  sandbox d
  out="$d/bad.md"
  mutate_result "$FIXTURE_ROOT/FX-RS-good-partial-validation-not-performed.md" "$out" \
    "- Integration test against the live endpoint was not run because test credentials were not available in this environment." \
    "- \`None\`"
  mutate_result "$out" "$out" \
    "- Confirm rate-limit response code with the endpoint owner before merge." \
    "- \`None\`"
  expect_invalid "$out" "Validation-Not-Performed-negative" "requires evidence of incompleteness"
  echo "passed: FX-RS-validation-not-performed"
}

# --- 3. Files Read / Changed 분리 -------------------------------------------

fx_files_read_changed_separation() {
  expect_valid "$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md" "Files-Read-Changed-positive"
  has_exact_files_read_changed_headings "$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md" ||
    fail "Files-Read-Changed: expected exactly one Files Read and one Files Changed heading"

  local d out duplicate_out
  sandbox d
  out="$d/bad.md"
  mutate_result "$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md" "$out" \
    "## Files Changed" \
    "## Files Read2renamed"
  if has_exact_files_read_changed_headings "$out"; then
    fail "Files-Read-Changed-negative: accepted a missing Files Changed heading"
  fi
  expect_invalid "$out" "Files-Read-Changed-negative" "missing required heading: ## Files Changed"

  duplicate_out="$d/duplicate.md"
  mutate_result "$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md" "$duplicate_out" \
    "## Files Read" \
    $'## Files Read\n## Files Read'
  if has_exact_files_read_changed_headings "$duplicate_out"; then
    fail "Files-Read-Changed-negative: accepted a duplicate Files Read heading"
  fi
  expect_invalid "$duplicate_out" "Files-Read-Changed-duplicate-validator" "duplicate required heading: ## Files Read"
  echo "passed: FX-RS-files-read-changed-separation"
}

# --- 4. Scope Deviation ------------------------------------------------------

fx_scope_deviation() {
  expect_valid "$FIXTURE_ROOT/FX-RS-good-scope-deviation.md" "Scope-Deviation-positive"

  local d out
  sandbox d
  out="$d/bad.md"
  mutate_result "$FIXTURE_ROOT/FX-RS-good-scope-deviation.md" "$out" \
    "\`execution_status\`: \`partial\`" \
    "\`execution_status\`: \`complete\`"
  expect_invalid "$out" "Scope-Deviation-negative" "complete but Scope Deviations is non-empty"
  echo "passed: FX-RS-scope-deviation"
}

# --- 5. Missing Result -------------------------------------------------------

fx_missing_result() {
  local d
  sandbox d
  local out
  out="$(node "$VALIDATOR" "$d/does-not-exist.md" 2>&1)" && fail "Missing-Result: expected non-zero exit"
  case "$out" in
    *"missing_result"*) ;;
    *) fail "Missing-Result: expected missing_result message, got: $out" ;;
  esac
  echo "passed: FX-RS-missing-result"
}

# --- 6. Partial Result -------------------------------------------------------

fx_partial_result() {
  expect_valid "$FIXTURE_ROOT/FX-RS-good-partial-validation-not-performed.md" "Partial-Result-positive"

  local d out
  sandbox d
  out="$d/bad.md"
  mutate_result "$FIXTURE_ROOT/FX-RS-good-partial-validation-not-performed.md" "$out" \
    "- Integration test against the live endpoint was not run because test credentials were not available in this environment." \
    "- \`None\`"
  mutate_result "$out" "$out" \
    "- Confirm rate-limit response code with the endpoint owner before merge." \
    "- \`None\`"
  expect_invalid "$out" "Partial-Result-negative" "requires evidence of incompleteness"

  # The partial patch is usable, but adding the required rate-limit behavior
  # awaits an external decision. The completed syntax check still stands.
  mutate_result "$out" "$out" \
    '- Added a bounded retry loop; integration test was not run due to missing test credentials.' \
    '- Added a bounded retry loop. Rate-limit backoff is pending an endpoint owner decision.'
  mutate_result "$out" "$out" \
    '- `Integration test passing`: `unmet` - not run, see Validation Not Performed' \
    '- `Honor the endpoint reset header`: `blocked` - waiting for the endpoint owner to confirm timestamp units'
  mutate_result "$out" "$out" \
    '- Obtain test credentials and run the integration test before merging.' \
    '- Ask the endpoint owner for the reset-header format, then implement rate-limit backoff.'
  mutate_result "$out" "$out" $'## Blocked Reasons\n\n- `None`' \
    $'## Blocked Reasons\n\n- The endpoint owner must confirm whether X-RateLimit-Reset uses seconds or milliseconds before backoff can be added.'
  expect_valid "$out" "Partial-Result-with-blocked-follow-up"

  local example reasons
  example="$d/example.md"
  for reasons in \
    $'> - Example blocker from the template.\nThis line continues its quoted example.' \
    $'- > An example provided by another worker.' \
    $'> An example provided by another worker.\n\n- `<reason the work is blocked>`' \
    $'* None\n+ `None`\n1. `None`' \
    '- ``<reason the work is blocked>``' \
    $'- `<reason the work\n  is blocked>`' \
    $'***\n\n[example]: https://example.com/' \
    '- <span></span>' \
    '- <!-- note --> <span></span>'; do
    mutate_result "$out" "$example" \
      '- The endpoint owner must confirm whether X-RateLimit-Reset uses seconds or milliseconds before backoff can be added.' \
      "$reasons"
    expect_invalid "$example" "Partial-Result-with-only-an-example-or-placeholder" "requires evidence of incompleteness"
  done

  mutate_result "$out" "$example" \
    '- The endpoint owner must confirm whether X-RateLimit-Reset uses seconds or milliseconds before backoff can be added.' \
    $'> An example provided by another worker.\n\n- The endpoint owner must confirm `X-RateLimit-Reset`\n  units before backoff can be added.'
  expect_valid "$example" "Partial-Result-with-reason-after-quoted-example"

  for reasons in \
    $'> <!-- example -->\nThe endpoint owner must confirm units.' \
    $'> Example\n<!-- End of quoted example -->\nThe endpoint owner must confirm units.' \
    '- <!-- note --> The endpoint owner must confirm units.' \
    $'> <div>\n> Example only.\n> </div>\nThe endpoint owner must confirm units.'; do
    mutate_result "$out" "$example" \
      '- The endpoint owner must confirm whether X-RateLimit-Reset uses seconds or milliseconds before backoff can be added.' \
      "$reasons"
    expect_valid "$example" "Partial-Result-with-reason-after-comment-or-quoted-block"
  done

  mutate_result "$out" "$out" \
    '- The endpoint owner must confirm whether X-RateLimit-Reset uses seconds or milliseconds before backoff can be added.' \
    $'<!-- A comment describing how to record a blocker. -->\n```markdown\n- An example blocker.\n```\n- `<reason the work is blocked>`'
  expect_invalid "$out" "Partial-Result-without-visible-blocker" "requires evidence of incompleteness"

  mutate_result "$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md" "$out" \
    $'## Blocked Reasons\n\n- `None`' \
    $'## Blocked Reasons\n\n- The requested reviewer decision is still pending.'
  expect_invalid "$out" "Complete-Result-with-blocker" "execution_status=complete but Blocked Reasons is non-empty"
  echo "passed: FX-RS-partial-result"
}

# --- 7. Blocked Result -------------------------------------------------------

fx_blocked_result() {
  expect_valid "$FIXTURE_ROOT/FX-RS-good-blocked.md" "Blocked-Result-positive"

  local d out
  sandbox d
  out="$d/bad.md"
  mutate_result "$FIXTURE_ROOT/FX-RS-good-blocked.md" "$out" \
    '- `blocker_type`: `missing_access` - description: no IAM grant for this account on the target secrets manager project; required_access: "secretmanager.versions.access on project X"; recommended_next_action: "Request access grant from the project owner, then resume this task"' \
    '- `None`'
  expect_invalid "$out" "Blocked-Result-negative" "requires at least one entry under Blocked Reasons"
  echo "passed: FX-RS-blocked-result"
}

# --- 8. Status gates reject untouched template prompts ---------------------

fx_status_gate_template_placeholders() {
  local complete="$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md"
  local partial="$FIXTURE_ROOT/FX-RS-good-partial-validation-not-performed.md"
  local blocked="$FIXTURE_ROOT/FX-RS-good-blocked.md"
  local d out
  sandbox d
  out="$d/placeholder.md"

  mutate_result "$complete" "$out" \
    '- `bash -n README.md` is not applicable to Markdown; visually diffed the single-line change against the surrounding install steps.' \
    '- <validation that was actually performed>'
  expect_invalid "$out" "Complete-Validation-Performed-placeholder" "requires at least one entry under Validation Performed"

  # A real entry may mention a template prompt; only the exact prompt line is empty.
  mutate_result "$complete" "$out" \
    '- `bash -n README.md` is not applicable to Markdown; visually diffed the single-line change against the surrounding install steps.' \
    '- The report explains why `<validation that was actually performed>` was not applicable and records a visual diff.'
  expect_valid "$out" "Complete-Validation-Performed-placeholder-mentioned-in-evidence"

  mutate_result "$partial" "$out" \
    '- Integration test against the live endpoint was not run because test credentials were not available in this environment.' \
    '- <validation that was requested or expected but not performed, with reason>'
  mutate_result "$out" "$out" \
    '- Confirm rate-limit response code with the endpoint owner before merge.' \
    '- <open issue or question>'
  expect_invalid "$out" "Partial-Validation-And-Issue-placeholders" "requires evidence of incompleteness"

  mutate_result "$blocked" "$out" \
    '- `blocker_type`: `missing_access` - description: no IAM grant for this account on the target secrets manager project; required_access: "secretmanager.versions.access on project X"; recommended_next_action: "Request access grant from the project owner, then resume this task"' \
    '- <reason the work is blocked>'
  expect_invalid "$out" "Blocked-Reason-placeholder" "requires at least one entry under Blocked Reasons"
  echo "passed: FX-RS-status-gate-template-placeholders"
}

# --- 9. Ambiguous sections and metadata --------------------------------------

fx_ambiguous_result() {
  local src="$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md"
  local d out
  sandbox d
  out="$d/ambiguous.md"

  # A later empty section must not erase an earlier reported deviation.
  mutate_result "$src" "$out" "## Scope Deviations" \
    $'## Scope Deviations\n\n- Modified an out-of-scope file.\n\n## Scope Deviations'
  expect_invalid "$out" "Scope-Deviations-duplicate" "duplicate required heading: ## Scope Deviations"

  mutate_result "$src" "$out" "## Contract Metadata" \
    $'## Contract Metadata\n\n- `execution_status`: `blocked`\n\n## Contract Metadata'
  expect_invalid "$out" "Contract-Metadata-duplicate" "duplicate required heading: ## Contract Metadata"

  mutate_result "$src" "$out" '- `execution_status`: `complete`' \
    $'- `execution_status`: `complete`\n- `execution_status`: `blocked`'
  expect_invalid "$out" "Execution-Status-conflict" "duplicate Contract Metadata field: execution_status"

  mutate_result "$src" "$out" '- `receipt_status`: `received`' \
    $'- `receipt_status`: `received`\n- `receipt_status`: `missing`'
  expect_invalid "$out" "Receipt-Status-conflict" "duplicate Contract Metadata field: receipt_status"

  mutate_result "$src" "$out" '- `created_by`: `fixture-worker`' \
    $'- `created_by`: `fixture-worker`\n- `created_by`: `different-worker`'
  expect_invalid "$out" "Created-By-conflict" "duplicate Contract Metadata field: created_by"

  mutate_result "$src" "$out" '- `execution_status`: `complete`' \
    $'- `execution_status`: `complete`\n- `execution_status`: `complete`'
  expect_invalid "$out" "Execution-Status-identical-duplicate" "duplicate Contract Metadata field: execution_status"

  # Text that mentions a field or heading in ordinary prose is not a duplicate.
  mutate_result "$src" "$out" "## Summary" \
    $'## Summary\n\nThe earlier label was `execution_status`: `blocked`; ## Summary is the section name.'
  expect_valid "$out" "Status-And-Heading-prose-mention"

  # Examples and comments are not additional visible sections or claims.
  mutate_result "$src" "$out" "## Summary" \
    $'## Summary\n\n```markdown\n## Summary\n```'
  expect_valid "$out" "Fenced-Required-Heading-example"

  mutate_result "$src" "$out" '- `execution_status`: `complete`' \
    $'- `execution_status`: `complete`\n<!--\n- `execution_status`: `blocked`\n-->'
  expect_valid "$out" "Commented-Execution-Status-example"

  mutate_result "$src" "$out" '- `execution_status`: `complete`' \
    $'- `execution_status`: `complete`\n```markdown\n- `execution_status`: `blocked`\n```'
  expect_valid "$out" "Fenced-Execution-Status-example"

  mutate_result "$src" "$out" "## Summary" \
    $'## Summary\n\n<!--\n## Summary\n-->'
  expect_valid "$out" "Commented-Required-Heading-example"

  # Result bodies retain code-formatted evidence and deviations as data.
  mutate_result "$src" "$out" \
    '- `bash -n README.md` is not applicable to Markdown; visually diffed the single-line change against the surrounding install steps.' \
    $'```text\nObserved command result: validation passed.\n```'
  expect_valid "$out" "Fenced-Validation-Performed-evidence"

  mutate_result "$src" "$out" \
    '- `bash -n README.md` is not applicable to Markdown; visually diffed the single-line change against the surrounding install steps.' \
    '    Observed command result: validation passed.'
  expect_valid "$out" "Indented-Validation-Performed-evidence"

  mutate_result "$src" "$out" \
    '- `bash -n README.md` is not applicable to Markdown; visually diffed the single-line change against the surrounding install steps.' \
    '<pre>Observed command result: validation passed.</pre>'
  expect_valid "$out" "Pre-Validation-Performed-evidence"

  mutate_result "$src" "$out" $'## Scope Deviations\n\n- `None`' \
    $'## Scope Deviations\n\n```text\nModified an out-of-scope file.\n```'
  expect_invalid "$out" "Fenced-Scope-Deviation-preserved" "complete but Scope Deviations is non-empty"

  mutate_result "$src" "$out" $'## Scope Deviations\n\n- `None`' \
    $'## Scope Deviations\n\n    Modified an out-of-scope file.'
  expect_invalid "$out" "Indented-Scope-Deviation-preserved" "complete but Scope Deviations is non-empty"

  mutate_result "$src" "$out" $'## Scope Deviations\n\n- `None`' \
    $'## Scope Deviations\n\n<pre>Modified an out-of-scope file.</pre>'
  expect_invalid "$out" "Pre-Scope-Deviation-preserved" "complete but Scope Deviations is non-empty"

  mutate_result "$src" "$out" '- `execution_status`: `complete`' \
    $'- `execution_status`: `complete`\n-\n`execution_status`: `blocked`'
  expect_invalid "$out" "Multiline-Execution-Status-conflict" "duplicate Contract Metadata field: execution_status"

  # A heading containing only a comment must not create a new empty section.
  mutate_result "$src" "$out" "## Summary" \
    $'## Summary\n\n## <!-- example-only heading -->'
  expect_valid "$out" "Comment-Only-Heading-example"

  mutate_result "$src" "$out" "## Summary" \
    $'## Summary\n\nRESULT_SECTION_LINE_ and RESULT_SECTION_LINE__ are ordinary user data.'
  expect_valid "$out" "Heading-Marker-input-collision"

  mutate_result "$src" "$out" "## Files Read" \
    $'```markdown\n## Files Read\n```\n\n## Files Read'
  expect_valid "$out" "Hidden-Heading-before-Visible-Heading"

  mutate_result "$src" "$out" "## Summary" \
    $'## Summary\n\n```markdown\n## Summary\n```\n\n## Summary'
  expect_invalid "$out" "Visible-Duplicate-after-Hidden-Heading" "duplicate required heading: ## Summary"
  echo "passed: FX-RS-ambiguous-result"
}

fx_result_section_boundaries() {
  local src="$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md"
  local validation='- `bash -n README.md` is not applicable to Markdown; visually diffed the single-line change against the surrounding install steps.'
  local d out heading
  sandbox d
  out="$d/boundaries.md"

  for heading in '# Separate Handoff' $'Separate Handoff\n================' \
    $'Separate Handoff\n----------------' $'Separate handoff\nwith a multiline title\n----------------------' \
    '##' '## ###' '## <!-- Anonymous section -->'; do
    mutate_result "$src" "$out" "$validation" "$heading"$'\n\n'"$validation"
    expect_invalid "$out" "Validation-After-Section-Boundary" "requires at least one entry under Validation Performed"
  done

  for heading in '### Command output' $'```text\n# Captured command output\n```' \
    $'<!--\n# Heading in a comment\n-->'; do
    mutate_result "$src" "$out" "$validation" "$heading"$'\n\n'"$validation"
    expect_valid "$out" "Validation-Within-Section"
  done

  local non_evidence
  for non_evidence in '### Placeholder heading' '<!-- instructional comment -->' \
    $'<!--\n- Example successful validation.\n-->' '- <!-- comment in an empty list item -->' \
    '> <!-- comment in an empty quote -->' '> - <!-- comment in a quoted list -->' \
    '---' '* None' '> None' '[test]: https://example.com' \
    '[test]:https://example.com' '<div><!-- example only --></div>' \
    '<div class="example"><!-- example only --></div>' '<pre><code></code></pre>' \
    '<pre><code class="language-text"></code></pre>'  \
    '<!-- first comment --> <!-- second comment -->' $'```text\n```' '<pre><!-- example only --></pre>'; do
    mutate_result "$src" "$out" "$validation" "$non_evidence"$'\n\n# Appendix\n\n'"$validation"
    expect_invalid "$out" "No-Validation-Evidence-Before-Appendix" "requires at least one entry under Validation Performed"
  done

  local evidence
  for evidence in '> Command output: 15 fixtures passed' '[Tests]: 15 fixtures passed' \
    $'<div>\nTests passed: 15 fixtures\n</div>' $'```text\n<!-- literal command output -->\n```' \
    '    <!-- literal command output -->' $'<pre>\n15 fixtures passed\n</pre>' \
    '>     <!-- literal command output -->' '-     <!-- literal command output -->' \
    '<!-- metadata note --> Tests passed.' $'<!-- metadata note\n--> Tests passed.'; do
    mutate_result "$src" "$out" "$validation" "$evidence"$'\n\n# Appendix\n\n'"$validation"
    expect_valid "$out" "Reported-Validation-Evidence-Before-Appendix"
  done

  mutate_result "$src" "$out" '- `execution_status`: `complete`' \
    $'# Unrelated metadata\n\n- `execution_status`: `complete`'
  expect_invalid "$out" "Execution-Status-Outside-Contract-Metadata" "execution_status must be one of"

  mutate_result "$src" "$out" "## Summary" $'Summary\n-------'
  expect_invalid "$out" "Template-Required-Heading-Remains-ATX" "missing required heading: ## Summary"
  echo "passed: FX-RS-section-boundaries"
}

fx_completion_criteria_status() {
  local src="$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md"
  local d out status
  sandbox d
  out="$d/criteria.md"
  expect_valid "$src" "Complete-All-Criteria-Met"

  for status in unmet partial blocked; do
    mutate_result "$src" "$out" '`Typo corrected`: `met`' "\`Typo corrected\`: \`$status\`"
    expect_invalid "$out" "Complete-Criterion-$status" "contradicts Completion Criteria Results status=$status"
  done

  for status in unknown not_met passed; do
    mutate_result "$src" "$out" '`Typo corrected`: `met`' "\`Typo corrected\`: \`$status\`"
    expect_invalid "$out" "Complete-Criterion-Unknown-$status" "unrecognized criterion or status"
  done

  mutate_result "$src" "$out" '`Typo corrected`: `met`' '`Typo corrected`: `None`'
  expect_invalid "$out" "Complete-Criterion-Status-None" "unrecognized criterion or status"
  mutate_result "$src" "$out" '`Typo corrected`: `met`' '`Typo corrected`: `<met | unmet | partial | blocked>`'
  expect_invalid "$out" "Complete-Criterion-Status-Placeholder" "unrecognized criterion or status"

  mutate_result "$src" "$out" '- `Typo corrected`: `met` - verified by grep' '- `None`: `met` - verified by grep'
  expect_invalid "$out" "Complete-Criterion-Name-None" "requires a filled Completion Criteria Results criterion name"
  mutate_result "$src" "$out" '- `Typo corrected`: `met` - verified by grep' '- `<criterion>`: `met` - verified by grep'
  expect_invalid "$out" "Complete-Criterion-Name-Placeholder" "requires a filled Completion Criteria Results criterion name"
  mutate_result "$src" "$out" '- `Typo corrected`: `met` - verified by grep' '- `Typo corrected`: `met` - None'
  expect_invalid "$out" "Complete-Criterion-Evidence-None" "requires Completion Criteria Results evidence or a reason"
  mutate_result "$src" "$out" '- `Typo corrected`: `met` - verified by grep' '- `Typo corrected`: `met` - `None`'
  expect_invalid "$out" "Complete-Criterion-Evidence-None-Inline-Code" "requires Completion Criteria Results evidence or a reason"
  mutate_result "$src" "$out" '- `Typo corrected`: `met` - verified by grep' \
    '- `Typo corrected`: `met` - `<evidence or reason>`'
  expect_invalid "$out" "Complete-Criterion-Evidence-Placeholder" "requires Completion Criteria Results evidence or a reason"

  mutate_result "$src" "$out" '- `Typo corrected`: `met` - verified by grep' \
    '- `criterion / label?`: `met` - arbitrary opaque evidence text'
  expect_valid "$out" "Complete-Criterion-Opaque-Name-And-Evidence"

  mutate_result "$src" "$out" '- `Typo corrected`: `met` - verified by grep' '- Typo corrected: complete'
  expect_invalid "$out" "Complete-Criterion-Malformed" "unrecognized criterion or status"
  mutate_result "$src" "$out" '- `Typo corrected`: `met` - verified by grep' '- `None`'
  expect_invalid "$out" "Complete-Criteria-Empty" "requires explicit met Completion Criteria Results"

  expect_valid "$FIXTURE_ROOT/FX-RS-good-partial-validation-not-performed.md" "Partial-Criterion-Unmet"

  mutate_result "$src" "$out" $'## Validation Not Performed\n\n- `None`' \
    $'## Validation Not Performed\n\n- Optional deployment smoke check was not requested for this unit.'
  mutate_result "$out" "$out" '## Validation Results' \
    $'## Validation Results\n\n- `Optional deployment smoke check`: `not_run` - outside this approved unit'
  expect_valid "$out" "Complete-Optional-Validation-Not-Run"

  mutate_result "$src" "$out" '- `Typo corrected`: `met` - verified by grep' \
    '- `User-approved candidate ready for review`: `met` - candidate diff and local checks available; merge is a later unit'
  mutate_result "$out" "$out" $'## Open Issues\n\n- `None`' \
    $'## Open Issues\n\n- PR is unmerged; merge is outside this user-approved candidate completion unit.'
  expect_valid "$out" "Complete-Unmerged-Candidate-Own-AC-Met"

  mutate_result "$src" "$out" '## Completion Criteria Results' \
    $'## Completion Criteria Results\n\n<!--\n- `<criterion>`: `met` - `<evidence or reason>`\n-->\n\n```markdown\n- `None`: `met` - None\n```'
  expect_valid "$out" "Complete-Criteria-Comment-And-Fenced-Examples"

  mutate_result "$src" "$out" '- `Typo corrected`: `met` - verified by grep' \
    $'```markdown\n- `Typo corrected`: `met` - example only\n```'
  expect_invalid "$out" "Complete-Only-Fenced-Criteria" "requires explicit met Completion Criteria Results"
  echo "passed: FX-RS-completion-criteria-status"
}

fx_required_metadata_unfilled() {
  local src="$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md"
  local d out
  sandbox d
  out="$d/metadata.md"
  expect_valid "$src" "Required-Metadata-Complete-positive"

  expect_unfilled_metadata "$src" "$out" schema_version 1.0 None "Required-Metadata-schema-version-none"
  expect_unfilled_metadata "$src" "$out" artifact_version 1 None "Required-Metadata-artifact-version-none"
  expect_unfilled_metadata "$src" "$out" result_ref result-20260720-090000-fixture None "Required-Metadata-result-ref-none"
  expect_none_metadata_compatible "$src" "$out" contract_validation_status valid "Required-Metadata-contract-validation-status-none-compatible"
  expect_none_metadata_compatible "$src" "$out" parse_status not_applicable "Required-Metadata-parse-status-none-compatible"
  expect_none_metadata_compatible "$src" "$out" artifact_write_status written "Required-Metadata-artifact-write-status-none-compatible"

  local status_src status_name
  for status_src in FX-RS-good-partial-validation-not-performed FX-RS-good-blocked; do
    status_name="${status_src#FX-RS-good-}"
    expect_none_metadata_compatible "$FIXTURE_ROOT/$status_src.md" "$out" contract_validation_status valid "Required-Metadata-$status_name-contract-validation-status-none-compatible"
    expect_none_metadata_compatible "$FIXTURE_ROOT/$status_src.md" "$out" parse_status not_applicable "Required-Metadata-$status_name-parse-status-none-compatible"
    expect_none_metadata_compatible "$FIXTURE_ROOT/$status_src.md" "$out" artifact_write_status written "Required-Metadata-$status_name-artifact-write-status-none-compatible"
  done
  expect_unfilled_metadata "$src" "$out" sensitive_data_status none_detected None "Required-Metadata-sensitive-data-status-none"
  expect_unfilled_metadata "$src" "$out" created_at 2026-07-20T09:00:00Z None "Required-Metadata-created-at-none"
  expect_unfilled_metadata "$src" "$out" created_by fixture-worker None "Required-Metadata-created-by-none"
  expect_unfilled_metadata "$src" "$out" review_state not_reviewed None "Required-Metadata-review-state-none"

  local field entry empty_entry
  for field in schema_version artifact_version result_ref sensitive_data_status created_at created_by review_state; do
    entry=$(grep -F -- "- \`$field\`:" "$src")
    empty_entry="- \`$field\`:"
    mutate_result "$src" "$out" "$entry" ''
    expect_invalid "$out" "Required-Metadata-$field-missing" "Contract Metadata missing $field"
    mutate_result "$src" "$out" "$entry" "$empty_entry"
    expect_invalid "$out" "Required-Metadata-$field-empty" "Contract Metadata has unfilled required field: $field"
    mutate_result "$src" "$out" "$entry" "$empty_entry"$'\n\nUnrelated paragraph.'
    expect_invalid "$out" "Required-Metadata-$field-unrelated-paragraph" "Contract Metadata has unfilled required field: $field"
    mutate_result "$src" "$out" "$entry" "$empty_entry"$'\n  ```text\n  Example.\n  ```\n  Unrelated prose.'
    expect_invalid "$out" "Required-Metadata-$field-code-block-before-prose" "Contract Metadata has unfilled required field: $field"
    mutate_result "$src" "$out" "$entry" "$empty_entry"$'\n  '"${entry#*: }"
    expect_valid "$out" "Required-Metadata-$field-indented-continuation"
  done
  local indent
  for field in result_ref created_by source_handoff_ref execution_status receipt_status; do
    entry=$(grep -F -- "- \`$field\`:" "$src")
    for indent in '' ' '; do
      mutate_result "$src" "$out" "$entry" "- \`$field\`:"$'\n'"$indent${entry#*: }"
      expect_valid "$out" "Required-Metadata-$field-lazy-code-continuation-${#indent}"
    done
  done
  local block
  for block in '# Unrelated heading' '---' '***' '___'; do
    mutate_result "$src" "$out" '- `result_ref`: `result-20260720-090000-fixture`' \
      $'- `result_ref`:\n  '"$block"
    expect_invalid "$out" "Required-Metadata-result-ref-nested-block-$block" "Contract Metadata has unfilled required field: result_ref"
  done
  for field in contract_validation_status parse_status artifact_write_status; do
    entry=$(grep -F -- "- \`$field\`:" "$src")
    mutate_result "$src" "$out" "$entry" ''
    expect_invalid "$out" "Required-Metadata-$field-missing" "Contract Metadata missing $field"
  done

  mutate_result "$src" "$out" '- `sensitive_data_status`: `none_detected`' \
    $'```markdown\n- `sensitive_data_status`: `none_detected`\n```'
  expect_invalid "$out" "Required-Metadata-sensitive-data-status-fenced-only" "Contract Metadata missing sensitive_data_status"

  mutate_result "$src" "$out" '- `sensitive_data_status`: `none_detected`' \
    $'- `sensitive_data_status`: `none_detected`\n- `sensitive_data_status`: `contains_sensitive_data`'
  expect_invalid "$out" "Required-Metadata-sensitive-data-status-conflicting" "duplicate Contract Metadata field: sensitive_data_status"

  mutate_result "$src" "$out" '- `result_ref`: `result-20260720-090000-fixture`' \
    $'- `result_ref`: `result-20260720-090000-fixture`\n- `result_ref`: `different-result`'
  expect_invalid "$out" "Required-Metadata-result-ref-conflicting" "duplicate Contract Metadata field: result_ref"

  mutate_result "$src" "$out" '- `execution_status`: `complete`' '- `execution_status`: `None`'
  expect_invalid "$out" "Required-Metadata-execution-status-none" "execution_status must be one of complete/partial/failed/blocked"
  mutate_result "$src" "$out" '- `execution_status`: `complete`' '- `execution_status`: `<complete | partial | failed | blocked>`'
  expect_invalid "$out" "Required-Metadata-execution-status-placeholder" "execution_status must be one of complete/partial/failed/blocked"
  mutate_result "$src" "$out" '- `receipt_status`: `received`' '- `receipt_status`: `None`'
  expect_invalid "$out" "Required-Metadata-receipt-status-none" "receipt_status must be 'received'"

  expect_unfilled_metadata "$src" "$out" result_ref result-20260720-090000-fixture \
    '<result-YYYYMMDD-HHMMSS-short-slug>' "Required-Metadata-result-ref-placeholder"
  expect_unfilled_metadata "$src" "$out" sensitive_data_status none_detected \
    '<none_detected | redacted | contains_sensitive_data | unknown>' "Required-Metadata-sensitive-data-status-placeholder"
  expect_unfilled_metadata "$src" "$out" created_at 2026-07-20T09:00:00Z \
    '<YYYY-MM-DDTHH:MM:SSZ>' "Required-Metadata-created-at-placeholder"
  expect_unfilled_metadata "$src" "$out" created_by fixture-worker \
    '<worker runtime or person>' "Required-Metadata-created-by-placeholder"

  mutate_result "$src" "$out" '- `result_ref`: `result-20260720-090000-fixture`' \
    '- `result_ref`: `opaque result reference / arbitrary wording`'
  mutate_result "$out" "$out" '- `created_by`: `fixture-worker`' '- `created_by`: `opaque worker label`'
  expect_valid "$out" "Required-Metadata-Opaque-Values"

  mutate_result "$src" "$out" '- `created_by`: `fixture-worker`' \
    $'- `created_by`: `fixture-worker`\n<!--\n- `result_ref`: `<result-YYYYMMDD-HHMMSS-short-slug>`\n- `created_at`: `<YYYY-MM-DDTHH:MM:SSZ>`\n-->\n```markdown\n- `sensitive_data_status`: `<none_detected | redacted | contains_sensitive_data | unknown>`\n```'
  expect_valid "$out" "Required-Metadata-Comment-And-Fenced-Examples"
  echo "passed: FX-RS-required-metadata-unfilled"
}

fx_filled_current_template() {
  local d out
  sandbox d
  out="$d/filled-template.md"
  # Fill the shipped template itself, retaining its prose. Replacing whole
  # sections with old fixtures would hide template/parser incompatibilities.
  node - "$out" <<'NODE'
const fs = require("fs");
let text = fs.readFileSync("templates/result-basic.md", "utf8");
const replacements = new Map([
  ["<result-YYYYMMDD-HHMMSS-short-slug>", "result-20261109-090000-template-fixture"],
  ["<handoff_ref from the Structured Handoff Candidate>", "handoff-20261109-080000-template-fixture"],
  ["<complete | partial | failed | blocked>", "complete"],
  ["<none_detected | redacted | contains_sensitive_data | unknown>", "none_detected"],
  ["<YYYY-MM-DDTHH:MM:SSZ>", "2026-11-09T09:00:00Z"],
  ["<worker runtime or person>", "fixture-worker"],
  ["<short result title>", "Approved candidate unit ready for review"],
  ["<brief outcome summary>", "Prepared the user-approved unmerged candidate unit."],
  ["<what was actually done>", "Prepared the candidate and checked its diff."],
  ["<validation that was actually performed>", "Checked the candidate diff against its approved scope."],
  ["<validation that was requested or expected but not performed, with reason>", "Optional deployment smoke check not run; deployment is outside this unit."],
  ["- `<validation name>`: `<pass | fail | blocked | not_run>` - `<evidence or reason>`", "- `Optional deployment smoke check`: `not_run` - outside this approved candidate unit"],
  ["- `<criterion>`: `<met | unmet | partial | blocked>` - `<evidence or reason>`", "- `Approved candidate prepared`: `met` - scoped candidate diff is available for review"],
  ["<open issue or question>", "Candidate is unmerged; merge is outside this approved completion unit."],
  ["<recommended next step for the human reviewer>", "Review the candidate and its evidence."],
]);
for (const [placeholder, value] of replacements) {
  if (!text.includes(placeholder)) throw new Error(`template placeholder missing: ${placeholder}`);
  text = text.split(placeholder).join(value);
}
// All unused optional examples are explicitly empty, rather than omitted.
text = text.replace(/<[^>\n]+>/g, "None");
text = text.split(/(?=^## )/m).map((section) => {
  const lines = section.split("\n");
  const hasContent = lines.some((line) => line.startsWith("- ") && line !== "- `None`");
  return (hasContent ? lines.filter((line) => line !== "- `None`") : lines).join("\n");
}).join("");
fs.writeFileSync(process.argv[2], text);
NODE
  expect_valid "$out" "Filled-Current-Template-Complete-Optional-Not-Run"
  echo "passed: FX-RS-filled-current-template"
}

fx_source_handoff_reference() {
  local src="$FIXTURE_ROOT/FX-RS-good-complete-validation-performed.md"
  local d out
  sandbox d
  out="$d/reference.md"
  expect_valid "$src" "Source-Handoff-Reference-positive"

  mutate_result "$src" "$out" '- `source_handoff_ref`: `handoff-20260720-085000-fixture`' ''
  expect_invalid "$out" "Source-Handoff-Reference-missing" "Contract Metadata missing source_handoff_ref"

  mutate_result "$src" "$out" '- `source_handoff_ref`: `handoff-20260720-085000-fixture`' '- `source_handoff_ref`: ``'
  expect_invalid "$out" "Source-Handoff-Reference-empty" "Contract Metadata missing source_handoff_ref"

  mutate_result "$src" "$out" '- `source_handoff_ref`: `handoff-20260720-085000-fixture`' '- `source_handoff_ref`: `None`'
  expect_invalid "$out" "Source-Handoff-Reference-none" "Contract Metadata missing source_handoff_ref"

  mutate_result "$src" "$out" '- `source_handoff_ref`: `handoff-20260720-085000-fixture`' \
    '- `source_handoff_ref`: `<handoff_ref from the Structured Handoff Candidate>`'
  expect_invalid "$out" "Source-Handoff-Reference-template-placeholder" "Contract Metadata missing source_handoff_ref"

  mutate_result "$src" "$out" '- `source_handoff_ref`: `handoff-20260720-085000-fixture`' \
    $'- `source_handoff_ref`: `handoff-20260720-085000-fixture`\n- `source_handoff_ref`: `handoff-other`'
  expect_invalid "$out" "Source-Handoff-Reference-conflicting" "duplicate Contract Metadata field: source_handoff_ref"

  mutate_result "$src" "$out" '- `source_handoff_ref`: `handoff-20260720-085000-fixture`' \
    '- `source_handoff_ref`: `opaque ref value (manual candidate)`'
  expect_valid "$out" "Source-Handoff-Reference-opaque-value"

  mutate_result "$src" "$out" '- `source_handoff_ref`: `handoff-20260720-085000-fixture`' \
    $'- `source_handoff_ref`: `handoff-20260720-085000-fixture`\n<!--\n- `source_handoff_ref`: `<handoff_ref from the Structured Handoff Candidate>`\n-->'
  expect_valid "$out" "Source-Handoff-Reference-comment-example"

  mutate_result "$src" "$out" '- `source_handoff_ref`: `handoff-20260720-085000-fixture`' \
    $'- `source_handoff_ref`: `handoff-20260720-085000-fixture`\n```markdown\n- `source_handoff_ref`: `<handoff_ref from the Structured Handoff Candidate>`\n```'
  expect_valid "$out" "Source-Handoff-Reference-fenced-placeholder-example"

  local status_src status_name
  for status_src in FX-RS-good-partial-validation-not-performed FX-RS-good-blocked; do
    status_name="${status_src#FX-RS-good-}"
    mutate_result "$FIXTURE_ROOT/$status_src.md" "$out" \
      '- `source_handoff_ref`: `handoff-20260720-085000-fixture`' \
      '- `source_handoff_ref`: `None`'
    expect_invalid "$out" "Source-Handoff-Reference-$status_name-none" "Contract Metadata missing source_handoff_ref"
  done
  echo "passed: FX-RS-source-handoff-reference"
}

fx_sandbox_cleanup() {
  local parent expected actual
  local -a remaining
  sandbox parent

  for expected in 0 37; do
    mkdir "$parent/$expected"
    actual=0
    (
      export -f cleanup sandbox
      TMPDIR="$parent/$expected" bash -euo pipefail -c '
        cleanup_dirs=()
        trap cleanup EXIT
        sandbox missing
        sandbox denied
        sandbox removable
        rm -rf -- "$missing"
        touch "$denied/denied"

        rm() {
          if [ "${!#}" = "$denied" ]; then
            return 42
          fi
          command rm "$@"
        }

        exit "$1"
      ' bash "$expected"
    ) || actual=$?
    [ "$actual" = "$expected" ] || fail "Sandbox cleanup: expected exit $expected, got $actual"

    remaining=("$parent/$expected"/oh-my-ai-result-fixture.*)
    if [ "${#remaining[@]}" -ne 1 ] || [ ! -f "${remaining[0]}/denied" ]; then
      fail "Sandbox cleanup: later sandbox remained after a missing directory or removal failure"
    fi
  done
  echo "passed: FX-RS-sandbox-cleanup"
}

# --- run everything ----------------------------------------------------------

require_file "$VALIDATOR"
for f in FX-RS-good-complete-validation-performed FX-RS-good-partial-validation-not-performed FX-RS-good-blocked FX-RS-good-scope-deviation; do
  require_file "$FIXTURE_ROOT/$f.md"
done

fx_validation_performed
fx_validation_structure_only
fx_validation_invisible_decoded
fx_validation_visible_only
fx_validation_not_performed
fx_files_read_changed_separation
fx_scope_deviation
fx_missing_result
fx_partial_result
fx_blocked_result
fx_status_gate_template_placeholders
fx_ambiguous_result
fx_result_section_boundaries
fx_source_handoff_reference
fx_required_metadata_unfilled
fx_completion_criteria_status
fx_filled_current_template
fx_sandbox_cleanup

echo "all Result Basic fixtures passed"
