#!/usr/bin/env bash
set -euo pipefail

REPO="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$REPO"

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/oh-my-ai-routing.XXXXXX")"
trap 'rm -rf -- "$TMP_ROOT"' EXIT

fail() {
  echo "fixture failure: $*" >&2
  exit 1
}

json_field() {
  local field="$1"
  node -e '
    const fs = require("fs");
    const field = process.argv[1];
    const parsed = JSON.parse(fs.readFileSync(0, "utf8"));
    const value = field.split(".").reduce((current, key) => current?.[key], parsed);
    if (value === null) process.stdout.write("null");
    else if (Array.isArray(value)) process.stdout.write(String(value.length));
    else if (value !== undefined) process.stdout.write(String(value));
  ' "$field"
}

run_work_start_consumer() {
  local index_path="$1"
  local task="$2"
  printf '%s' "$task" \
    | OH_MY_AI_SKILL_INDEX="$index_path" node scripts/work-start-skill-match.mjs --format=json
}

run_prompt_consumer() {
  local index_path="$1"
  local task="$2"
  printf '%s' "$task" \
    | OH_MY_AI_SKILL_INDEX="$index_path" node scripts/prompt-routing-hook.mjs --format=routing-json
}

assert_field() {
  local fixture_id="$1"
  local json="$2"
  local field="$3"
  local expected="$4"
  local actual
  actual="$(printf '%s' "$json" | json_field "$field")"
  [ "$actual" = "$expected" ] || fail "$fixture_id: expected $field=$expected, got $actual"
}

assert_consumer_parity() {
  local fixture_id="$1"
  local index_path="$2"
  local task="$3"
  local work_json prompt_json
  local field

  work_json="$(run_work_start_consumer "$index_path" "$task")"
  prompt_json="$(run_prompt_consumer "$index_path" "$task")"
  for field in routing_status routing_error_code; do
    [ "$(printf '%s' "$work_json" | json_field "$field")" = "$(printf '%s' "$prompt_json" | json_field "$field")" ] \
      || fail "$fixture_id: consumers disagree on $field"
  done
}

valid_index="$TMP_ROOT/valid.json"
ambiguous_index="$TMP_ROOT/ambiguous.json"
multiple_index="$TMP_ROOT/multiple.json"
malformed_index="$TMP_ROOT/malformed.json"
invalid_shape_index="$TMP_ROOT/invalid-shape.json"
missing_metadata_index="$TMP_ROOT/missing-metadata.json"
partial_metadata_index="$TMP_ROOT/partial-metadata.json"
unsupported_index="$TMP_ROOT/unsupported.json"
missing_index="$TMP_ROOT/does-not-exist.json"

printf '%s\n' '{"schema_version":1,"skills":[{"name":"alpha","path":"skills/alpha/SKILL.md","routing":{"visibility":"contextual","risk_level":"low","task_types":["test"],"triggers":[{"kind":"keyword","values":["alpha"]}]}}]}' > "$valid_index"
printf '%s\n' '{"schema_version":1,"skills":[{"name":"alpha","routing":{"visibility":"contextual","risk_level":"low","task_types":["test"],"triggers":[{"kind":"keyword","values":["shared"]}]}},{"name":"beta","routing":{"visibility":"contextual","risk_level":"low","task_types":["test"],"triggers":[{"kind":"keyword","values":["shared"]}]}}]}' > "$ambiguous_index"
printf '%s\n' '{"schema_version":1,"skills":[{"name":"alpha","routing":{"visibility":"contextual","risk_level":"low","task_types":["test"],"triggers":[{"kind":"keyword","values":["alpha","shared"]}]}},{"name":"beta","routing":{"visibility":"contextual","risk_level":"low","task_types":["test"],"triggers":[{"kind":"keyword","values":["shared"]}]}}]}' > "$multiple_index"
printf '%s\n' '{"schema_version":1,"skills":[' > "$malformed_index"
printf '%s\n' '{"schema_version":1,"skills":{}}' > "$invalid_shape_index"
printf '%s\n' '{"schema_version":1,"skills":[{"name":"missing-routing"},{"routing":{"visibility":"contextual"}}]}' > "$missing_metadata_index"
printf '%s\n' '{"schema_version":1,"skills":[{"name":"alpha","routing":{"visibility":"contextual","risk_level":"low","task_types":["test"],"triggers":[{"kind":"keyword","values":["alpha"]}]}},{"name":"broken"}]}' > "$partial_metadata_index"
printf '%s\n' '{"schema_version":1,"skills":[{"name":"intent-only","routing":{"visibility":"contextual","risk_level":"low","task_types":["test"],"triggers":[{"kind":"intent","values":["unsupported"]}]}}]}' > "$unsupported_index"

work_json="$(run_work_start_consumer "$valid_index" "nothing relevant")"
prompt_json="$(run_prompt_consumer "$valid_index" "nothing relevant")"
for json in "$work_json" "$prompt_json"; do
  assert_field "FX-RT-001" "$json" routing_status no_match
  assert_field "FX-RT-001" "$json" routing_error_code null
  assert_field "FX-RT-001" "$json" skill_candidates 0
  assert_field "FX-RT-001" "$json" warnings 0
done
echo "passed: FX-RT-001 normal-index-no-match"

work_json="$(run_work_start_consumer "$valid_index" "alpha")"
assert_field "FX-RT-002" "$work_json" routing_status matched
assert_field "FX-RT-002" "$work_json" skill_candidates 1
echo "passed: FX-RT-002 normal-index-match"

work_json="$(run_work_start_consumer "$ambiguous_index" "shared")"
assert_field "FX-RT-003" "$work_json" routing_status ambiguous
assert_field "FX-RT-003" "$work_json" skill_candidates 2
echo "passed: FX-RT-003 ambiguous"

work_json="$(run_work_start_consumer "$multiple_index" "alpha shared")"
assert_field "FX-RT-004" "$work_json" routing_status multiple_candidates
assert_field "FX-RT-004" "$work_json" skill_candidates 2
echo "passed: FX-RT-004 multiple-candidates"

for consumer in work prompt; do
  if [ "$consumer" = "work" ]; then
    json="$(run_work_start_consumer "$missing_index" "alpha")"
  else
    json="$(run_prompt_consumer "$missing_index" "alpha")"
  fi
  assert_field "FX-RT-010" "$json" routing_status unavailable
  assert_field "FX-RT-010" "$json" routing_error_code broken_index
  assert_field "FX-RT-010" "$json" skill_candidates 0
done
echo "passed: FX-RT-010 missing-index"

work_json="$(run_work_start_consumer "$malformed_index" "alpha")"
assert_field "FX-RT-011" "$work_json" routing_status unavailable
assert_field "FX-RT-011" "$work_json" routing_error_code broken_index
assert_field "FX-RT-011" "$work_json" skill_candidates 0
echo "passed: FX-RT-011 malformed-json"

work_json="$(run_work_start_consumer "$missing_metadata_index" "alpha")"
assert_field "FX-RT-012" "$work_json" routing_status unavailable
assert_field "FX-RT-012" "$work_json" routing_error_code missing_metadata
assert_field "FX-RT-012" "$work_json" skill_candidates 0
echo "passed: FX-RT-012 all-metadata-missing"

work_json="$(run_work_start_consumer "$partial_metadata_index" "alpha")"
assert_field "FX-RT-013" "$work_json" routing_status matched
assert_field "FX-RT-013" "$work_json" routing_error_code null
assert_field "FX-RT-013" "$work_json" skill_candidates 1
assert_field "FX-RT-013" "$work_json" warnings 1
echo "passed: FX-RT-013 partial-metadata"

work_json="$(run_work_start_consumer "$invalid_shape_index" "alpha")"
assert_field "FX-RT-014" "$work_json" routing_status unavailable
assert_field "FX-RT-014" "$work_json" routing_error_code broken_index
assert_field "FX-RT-014" "$work_json" skill_candidates 0
echo "passed: FX-RT-014 invalid-skills-shape"

work_json="$(run_work_start_consumer "$unsupported_index" "unsupported")"
assert_field "FX-RT-015" "$work_json" routing_status unavailable
assert_field "FX-RT-015" "$work_json" routing_error_code unsupported_trigger
assert_field "FX-RT-015" "$work_json" skill_candidates 0
echo "passed: FX-RT-015 unsupported-trigger"

for index_path in "$malformed_index" "$missing_metadata_index"; do
  for consumer in work prompt; do
    if [ "$consumer" = "work" ]; then
      json="$(run_work_start_consumer "$index_path" "alpha")"
    else
      json="$(run_prompt_consumer "$index_path" "alpha")"
    fi
    assert_field "FX-RT-020" "$json" skill_candidates 0
  done
done
echo "passed: FX-RT-020 false-candidate-prevention"

assert_consumer_parity "FX-RT-030/no-match" "$valid_index" "nothing relevant"
assert_consumer_parity "FX-RT-030/broken-index" "$malformed_index" "alpha"
assert_consumer_parity "FX-RT-030/missing-metadata" "$missing_metadata_index" "alpha"
assert_consumer_parity "FX-RT-030/partial-metadata" "$partial_metadata_index" "alpha"
echo "passed: FX-RT-030 consumer-status-parity"

# The generated Skill index must route an explicit Jira Create request to the
# optional workflow without invoking it or claiming any Jira mutation.
real_index="$REPO/skills/skill-index.json"
work_json="$(run_work_start_consumer "$real_index" "이 작업 Jira 티켓으로 만들어줘")"
prompt_json="$(run_prompt_consumer "$real_index" "이 작업 Jira 티켓으로 만들어줘")"
assert_field "FX-RT-040" "$work_json" routing_status matched
assert_field "FX-RT-040" "$work_json" skill_candidates 1
assert_consumer_parity "FX-RT-040" "$real_index" "이 작업 Jira 티켓으로 만들어줘"
printf '%s' "$work_json" | node -e '
  const input = JSON.parse(require("fs").readFileSync(0, "utf8"));
  if (input.skill_candidates?.[0]?.name !== "jira-ticket") process.exit(1);
' || fail "FX-RT-040: expected jira-ticket candidate"
echo "passed: FX-RT-040-explicit-jira-create-routing"

task="handoff 개발 결과 보고해줘"
prompt_json="$(run_prompt_consumer "$real_index" "$task")"
assert_field "FX-RT-041" "$prompt_json" routing_status matched
assert_field "FX-RT-041" "$prompt_json" skill_candidates 1
assert_field "FX-RT-041" "$prompt_json" skill_candidates.0.name engineering-communication-ko

hook_json="$(printf '{"prompt":"%s"}' "$task" | XDG_STATE_HOME="$TMP_ROOT/state" OH_MY_AI_SKILL_INDEX="$real_index" \
  node scripts/prompt-routing-hook.mjs --format=codex-json)"
hook_context="$(printf '%s' "$hook_json" | json_field hookSpecificOutput.additionalContext)"
[[ "$hook_context" == *'Handoff/PR signal: consider the `handoff-prompt` skill'* ]] \
  || fail "FX-RT-041: expected the separate handoff advisory"
[[ "$hook_context" == *'Skill routing candidates: `engineering-communication-ko` (matched: pattern). routing_status=matched.'* ]] \
  || fail "FX-RT-041: F1 advisory status disagrees with the displayed candidates"
echo "passed: FX-RT-041-filtered-f1-advisory-status"

# RPL-195: everyday Tech Hive phrasing must surface the tech-hive candidate,
# while generic F1 requests and quoted command mentions must not.
assert_tech_hive_candidate() {
  local fixture_id="$1"
  local task="$2"
  local expected="$3"
  local json actual
  for consumer in work prompt; do
    if [ "$consumer" = "work" ]; then
      json="$(run_work_start_consumer "$real_index" "$task")"
    else
      json="$(run_prompt_consumer "$real_index" "$task")"
    fi
    actual="$(printf '%s' "$json" | node -e '
      const input = JSON.parse(require("fs").readFileSync(0, "utf8"));
      process.stdout.write((input.skill_candidates || []).some(c => c.name === "tech-hive") ? "yes" : "no");
    ')"
    [ "$actual" = "$expected" ] || fail "$fixture_id ($consumer): tech-hive candidate expected=$expected actual=$actual for: $task"
  done
}
assert_tech_hive_candidate "FX-RT-050" "테크하이브 스킬 써서 정리해줘" yes
assert_tech_hive_candidate "FX-RT-050" "Tech Hive 스킬로 이 라이브러리 정리해줘" yes
assert_tech_hive_candidate "FX-RT-050" "이 기술 테크하이브에 정리" yes
assert_tech_hive_candidate "FX-RT-050" "이 기술 Tech Hive에 정리해줘" yes
assert_tech_hive_candidate "FX-RT-050" "/tech-hive" yes
assert_tech_hive_candidate "FX-RT-051" "F1로 핵심정리해줘" no
assert_tech_hive_candidate "FX-RT-051" "https://github.com/example/tool 정리해줘" no
assert_tech_hive_candidate "FX-RT-051" '"/tech-hive" 라는 명령은 뭐야?' no
assert_tech_hive_candidate "FX-RT-051" '`테크하이브 스킬 사용`이라고 쓰면 어떻게 돼?' no
echo "passed: FX-RT-050/051-tech-hive-natural-language-trigger"

node scripts/test-agent-return-routing.mjs
node scripts/test-complaint-signal-routing.mjs

echo "all routing fixtures passed"
