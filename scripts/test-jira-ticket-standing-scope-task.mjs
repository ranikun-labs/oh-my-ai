#!/usr/bin/env node
// RPL-225 standing scope(정본 §8.3 확장 개정) 오프라인 시험.
// 자동 승인은 Task·§8.3 발효·구조화된 standing_scope 근거·중복 없음·메타데이터·시작 단계 재검증이 모두 맞고,
// 설정과 입력의 더 엄격한 쪽이 careful이 아닐 때만 건별 승인 없이 Create를 허가한다.
// 설정 해석 결과는 ctx.configuredLevel 인자로 주입한다(환경변수를 바꾸지 않는다).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTRACT_FIELDS, applyJiraPreviewApproval, applyJiraSearchResult, beginJiraTicketCreateWorkflow,
  standingScopeDecision,
} from "./lib/jira-ticket-create-workflow.mjs";
import { handleJiraTicketRuntimeInput, capApprovalLevel } from "./lib/jira-ticket-runtime-entry.mjs";
import { applyJiraBundleApproval } from "./lib/jira-ticket-bundle.mjs";

// 두 원장 모두 테스트 전용 임시 디렉터리를 쓴다(사용자 state 디렉터리에 쓰지 않는다).
process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rpl225-task-preview-"));
process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rpl225-task-request-"));

const fixture = JSON.parse(fs.readFileSync(new URL("../fixtures/jira-ticket/task-83-path-fixtures.json", import.meta.url), "utf8"));
const contract = Object.fromEntries(CONTRACT_FIELDS.map((f) => [f, f === "Summary" ? "RPL-225 standing scope 시험" : `Verified ${f}`]));
const SITE = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" };
const CAPS = {
  "jira.search": { available: true, connection_verified: true },
  "jira.create": { available: true, connection_verified: true },
  "jira.read": { available: true, connection_verified: true },
};
const REF = "RPL-225 comment 12140";
const AUTHORITY = {
  kind: "standing_scope", authority_ref: REF, requester: "Owner", project: "RPL", issue_type: "Task", action: "create",
  scope: "RPL Task 신규 생성", revocation: "Jira 코멘트로 철회",
};
const NONE = { status: "none", tool_call_count: 1 };
// 설정 해석 결과 주입. 기본은 설정이 입력을 제한하지 않는 delegate다.
const ctxFor = (configuredLevel = "delegate") => ({ configuredLevel });

let seq = 0;
// §8.3 Metadata. 근거 authority_kind·authority_ref는 구조화 근거와 같은 값으로 맞춘다(기본 통과 조건).
function task83Metadata(mutate = () => {}) {
  const base = structuredClone(fixture.base_task_83);
  base.request_id = `rpl225-task-${process.pid}-${++seq}`;
  base.create_metadata.observed_at = new Date().toISOString();
  base.authority_kind = "standing_scope";
  base.authority_ref = REF;
  mutate(base);
  return { ...structuredClone(fixture.base_metadata), task_83: base };
}

// 진입점 경로(설정 제한 포함)로 시작한다.
function start(metadata, { level, authority = AUTHORITY, ctx = ctxFor(), extra = {} } = {}) {
  const input = {
    event: "start", runtime: "codex", contract, metadata, capabilities: CAPS, runtime_evidence: SITE, ...extra,
  };
  if (level !== undefined) input.approval_level = level;
  if (authority !== undefined) input.authority = authority;
  return { step: handleJiraTicketRuntimeInput(input, ctx), ctx };
}
const search = (state, result = NONE, ctx = ctxFor()) =>
  handleJiraTicketRuntimeInput({ event: "search_result", state, result }, ctx);
const created = (result) => result.required_action?.type === "jira.create_required";

// 1. 조건 충족 → 승인 왕복 없이 create_required, Evidence에 standing_scope 표시
{
  const { step } = start(task83Metadata(), { level: "report" });
  const result = search(step.state);
  assert.equal(created(result), true, "eligible Task goes straight to Create");
  assert.equal(result.report.approval_status, "approved");
  assert.equal(result.report.approval_source, "standing_scope");
  assert.equal(result.report.authority_ref, REF);
  assert.equal(result.state.preview_status, "consumed", "synthetic approval consumes the preview once");
  console.log("PASS: eligible-task-skips-preview-approval");
}

// 2. careful(입력) → 건별 승인
{
  const { step } = start(task83Metadata(), { level: "careful" });
  assert.equal(search(step.state).required_action.type, "preview_required", "careful keeps per-preview approval");
  console.log("PASS: careful-keeps-per-preview");
}

// 3. 승인 레벨 없음·오타 → 건별 승인
for (const level of [undefined, "Report", "owner", ""]) {
  const { step } = start(task83Metadata(), { level });
  assert.equal(search(step.state).required_action.type, "preview_required", `level ${JSON.stringify(level)} is careful`);
}
console.log("PASS: missing-or-unknown-level-per-preview");

// 4. 설정 careful + 입력 delegate → 건별 승인 (입력은 설정보다 엄격한 쪽으로만 낮출 수 있다)
{
  const ctx = ctxFor("careful");
  const { step } = start(task83Metadata(), { level: "delegate", ctx });
  assert.equal(step.state.approval_level, "careful", "start caps the input to the configured level");
  assert.equal(search(step.state, NONE, ctx).required_action.type, "preview_required");
  console.log("PASS: configured-careful-beats-input-delegate");
}

// 5. 입력 제한 규칙(순수): 올리는 입력은 설정으로 낮추고, 알 수 없는 입력은 careful이다
{
  assert.equal(capApprovalLevel("delegate", "report"), "report");
  assert.equal(capApprovalLevel("careful", "delegate"), "careful");
  assert.equal(capApprovalLevel(undefined, "delegate"), undefined);
  assert.equal(capApprovalLevel("owner", "delegate"), "careful");
  console.log("PASS: cap-only-lowers");
}

// 6. 진입점 search_result는 state에 손으로 넣은 레벨을 다시 제한한다(재검색 재현 차단)
{
  const ctx = ctxFor("careful");
  const { step } = start(task83Metadata(), { level: "careful", ctx });
  const tampered = { ...structuredClone(step.state), approval_level: "delegate" };
  assert.notEqual(search(tampered, NONE, ctx).required_action?.type, "jira.create_required", "tampered level cannot reach Create");
  console.log("PASS: search-recapped-from-configuration");
}

// 7. 중복 similar·unclear → Create 0
for (const result of [{ status: "similar", tool_call_count: 1, issue: null }, { status: "unclear", tool_call_count: 1 }]) {
  const { step } = start(task83Metadata(), { level: "delegate" });
  const out = search(step.state, result);
  assert.equal(created(out), false, `${result.status}: no Create`);
  assert.equal(out.report.create_call_count ?? 0, 0);
}
console.log("PASS: similar-or-unclear-no-create");

// 8. 구조화 근거 불량 → 건별 승인
{
  const cases = [
    ["empty ref", { ...AUTHORITY, authority_ref: "" }],
    ["bad ref format", { ...AUTHORITY, authority_ref: "chat-message-1" }],
    ["missing requester", { ...AUTHORITY, requester: undefined }],
    ["missing revocation", { ...AUTHORITY, revocation: "" }],
    ["wrong project", { ...AUTHORITY, project: "FIN" }],
    ["wrong action", { ...AUTHORITY, action: "update" }],
  ];
  for (const [label, authority] of cases) {
    const { step } = start(task83Metadata(), { level: "delegate", authority });
    assert.equal(search(step.state).required_action.type, "preview_required", `${label}: per-preview`);
  }
  console.log("PASS: malformed-structured-authority-per-preview");
}

// 9. §8.3 근거 불일치(등록 요청 kind, 다른 ref) → 건별 승인
{
  const reg = start(task83Metadata((t) => { t.authority_kind = "registered_request"; }), { level: "delegate" });
  assert.equal(search(reg.step.state).required_action.type, "preview_required", "registered_request is not standing");
  const other = start(task83Metadata((t) => { t.authority_ref = "RPL-999 comment 1"; }), { level: "delegate" });
  assert.equal(search(other.step.state).required_action.type, "preview_required", "ref mismatch is per-preview");
  console.log("PASS: task83-authority-mismatch-per-preview");
}

// 10. 쓰기 제한(READ-ONLY 등)은 상시 범위보다 우선한다
{
  for (const patch of [{ write_restricted: true }, { read_only: true }]) {
    const { step } = start({ ...task83Metadata(), ...patch }, { level: "delegate" });
    assert.equal(search(step.state).required_action.type, "preview_required", "write restriction refuses standing");
  }
  const { step } = start(task83Metadata(), { level: "delegate", authority: { ...AUTHORITY, write_restricted: true } });
  assert.equal(search(step.state).required_action.type, "preview_required", "authority-level restriction refuses");
  console.log("PASS: write-restriction-wins");
}

// 10b. 쓰기 제한 표지는 시작 입력 최상위·metadata·authority 세 곳 모두에서 본다. 없음과 false만 허용, 문자열 "true"도 거부
{
  const places = [
    ["top-level write_restricted", (extra) => ({ extra: { write_restricted: extra } }), "write_restricted"],
    ["top-level read_only", (extra) => ({ extra: { read_only: extra } }), "read_only"],
    ["metadata write_restricted", (v) => ({ meta: { write_restricted: v } }), "write_restricted"],
    ["metadata read_only", (v) => ({ meta: { read_only: v } }), "read_only"],
    ["authority write_restricted", (v) => ({ auth: { write_restricted: v } }), "write_restricted"],
    ["authority read_only", (v) => ({ auth: { read_only: v } }), "read_only"],
  ];
  for (const [label, make] of places) {
    for (const value of ["true", true, 1]) {
      const patch = make(value);
      const { step } = start(patch.meta ? { ...task83Metadata(), ...patch.meta } : task83Metadata(), {
        level: "delegate",
        authority: patch.auth ? { ...AUTHORITY, ...patch.auth } : AUTHORITY,
        extra: patch.extra ?? {},
      });
      assert.equal(search(step.state).required_action.type, "preview_required", `${label} ${String(value)} refuses standing`);
    }
    // false와 없음은 제한이 아니다.
    for (const value of [false, undefined]) {
      const patch = make(value);
      const { step } = start(patch.meta ? { ...task83Metadata(), ...patch.meta } : task83Metadata(), {
        level: "delegate",
        authority: patch.auth ? { ...AUTHORITY, ...patch.auth } : AUTHORITY,
        extra: patch.extra ?? {},
      });
      assert.equal(search(step.state).required_action.type, "jira.create_required", `${label} ${String(value)} does not restrict`);
    }
  }
  console.log("PASS: write-restriction-three-places-strict");
}

// 11. Bug·Sub-task·Epic·하위 작업(sub_issue)은 standing scope 대상이 아니다(순수 판정)
{
  const base = { approvalLevel: "delegate", authority: AUTHORITY, effective: fixture.base_task_83.effective,
    duplicateVerdict: "none", metadataValid: true, requestIdAvailable: true, issueTypeId: "10010", searchFlow: "fresh",
    task83AuthorityKind: "standing_scope", task83AuthorityRef: REF };
  for (const issueType of ["Bug", "Sub-task", "Epic"]) {
    assert.equal(standingScopeDecision({ ...base, issueType }).eligible, false, `${issueType} is not eligible`);
  }
  assert.equal(standingScopeDecision({ ...base, issueType: "Task", subIssue: true }).eligible, false, "sub_issue refused");
  console.log("PASS: bug-subtask-epic-not-eligible");
}

// 12. 조건별 거부 표
{
  const ok = { issueType: "Task", issueTypeId: "10010", authority: AUTHORITY, approvalLevel: "report",
    effective: fixture.base_task_83.effective, duplicateVerdict: "none", metadataValid: true, requestIdAvailable: true,
    searchFlow: "fresh", task83AuthorityKind: "standing_scope", task83AuthorityRef: REF, revalidationProblem: null };
  assert.equal(standingScopeDecision(ok).eligible, true, "baseline eligible");
  const rows = {
    "target mode": { targetMode: true }, "type id": { issueTypeId: "10011" }, "duplicate": { duplicateVerdict: "exact_duplicate" },
    "metadata": { metadataValid: false }, "request id": { requestIdAvailable: false },
    "scope empty": { authority: { ...AUTHORITY, scope: " " } }, "kind": { authority: { ...AUTHORITY, kind: "owner_direct" } },
    "effective": { effective: { status: "PROPOSED" } }, "stale search": { searchFlow: "stale" },
    "revalidation": { revalidationProblem: "계약 14필드 검증 실패" }, "write restricted": { writeRestricted: true },
    "careful": { approvalLevel: "careful" },
  };
  for (const [label, patch] of Object.entries(rows)) {
    assert.equal(standingScopeDecision({ ...ok, ...patch }).eligible, false, `${label} refused`);
  }
  console.log("PASS: condition-refusal-table");
}

// 13. 시작 단계가 막혔거나 표지를 손으로 넣거나 승인 전 계약을 바꿔도 자동 승인하지 않는다(MAJOR-2 회귀)
{
  const bad = structuredClone(contract); bad["Acceptance Criteria"] = "";
  const blockedStart = beginJiraTicketCreateWorkflow({ runtime: "codex", contract: bad, metadata: task83Metadata(), capabilities: CAPS, runtime_evidence: SITE, approval_level: "delegate", authority: AUTHORITY });
  assert.equal(blockedStart.required_action, null, "start blocked");
  assert.notEqual(applyJiraSearchResult(structuredClone(blockedStart.state), NONE).required_action?.type, "jira.create_required", "blocked start + search none: no Create");
  const forged = structuredClone(blockedStart.state); forged.search_expected = true; forged.search_consumed = false; forged.contract = bad;
  assert.notEqual(applyJiraSearchResult(forged, NONE).required_action?.type, "jira.create_required", "forged marker still re-validated");
  const { step } = start(task83Metadata(), { level: "delegate" });
  const mutated = structuredClone(step.state); mutated.contract = bad;
  assert.notEqual(search(mutated).required_action?.type, "jira.create_required", "contract changed after start: no Create");
  console.log("PASS: blocked-or-tampered-start-no-standing-create");
}

// 14. similar 뒤 같은 state에 search none을 다시 넣으면 자동 승인 자격을 잃는다(MAJOR-2)
{
  const { step } = start(task83Metadata(), { level: "delegate" });
  const similar = search(step.state, { status: "similar", tool_call_count: 1, issue: null });
  assert.equal(created(similar), false);
  assert.equal(created(search(structuredClone(similar.state), NONE)), false, "similar then none: no Create");
  console.log("PASS: similar-then-none-no-create");
}

// 15. 합성 승인은 한 번만 쓴다: 저장본 재적재·재검색으로 다시 Create 허가가 나오지 않는다
{
  const first = search(start(task83Metadata(), { level: "delegate" }).step.state);
  assert.equal(created(first), true);
  assert.equal(created(search(JSON.parse(JSON.stringify(first.state)), NONE)), false, "reloaded state does not re-authorize Create");
  const reapprove = applyJiraPreviewApproval(JSON.parse(JSON.stringify(first.state)), { status: "approved", preview_id: first.state.preview_id });
  assert.equal(created(reapprove), false, "consumed preview is not re-approved");
  console.log("PASS: synthetic-approval-not-reusable");
}

// 16. 승인 객체에 standing 근거를 넣는 호출은 거부한다(authority·source·authority_ref)
{
  const s2 = search(start(task83Metadata(), { level: "careful" }).step.state);
  assert.equal(s2.required_action.type, "preview_required");
  for (const forged of [
    { status: "approved", preview_id: s2.state.preview_id, authority: AUTHORITY },
    { status: "approved", preview_id: s2.state.preview_id, source: "standing_scope" },
    { status: "approved", preview_id: s2.state.preview_id, authority_ref: REF },
  ]) {
    const result = applyJiraPreviewApproval(structuredClone(s2.state), forged);
    assert.equal(created(result), false, "forged standing approval refused");
    assert.equal(result.report.approval_status, "blocked");
  }
  console.log("PASS: forged-standing-approval-refused");
}

// 17. 승인 레벨은 Preview 해시에 묶인다: 레벨을 바꾸면 건별 승인 기록이 무효다
{
  const s2 = search(start(task83Metadata(), { level: "careful" }).step.state);
  const changed = structuredClone(s2.state);
  changed.approval_level = "report";
  assert.equal(created(applyJiraPreviewApproval(changed, { status: "approved", preview_id: s2.state.preview_id })), false,
    "level change invalidates the approved preview");
  console.log("PASS: approval-level-bound-to-preview-hash");
}

// 18. 묶음 승인도 standing 근거 필드 흉내를 거부한다(source·authority_ref 포함)
{
  const state = { report: {}, preview_status: "published", preview: { items: [] }, preview_id: "f".repeat(64) };
  for (const approval of [{ status: "approved", preview_id: state.preview_id, source: "standing_scope" },
    { status: "approved", preview_id: state.preview_id, authority_ref: REF }]) {
    const result = applyJiraBundleApproval(structuredClone(state), approval);
    assert.equal(result.report.approval_status, "blocked", "bundle rejects standing fields");
    assert.equal(result.state.preview_status, "published", "bundle preview not consumed");
  }
  console.log("PASS: bundle-rejects-standing-fields");
}

console.log("jira-ticket standing scope (Task) offline cases passed: 18 groups");
