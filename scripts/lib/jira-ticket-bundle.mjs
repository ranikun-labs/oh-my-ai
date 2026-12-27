import { randomUUID } from "node:crypto";
import {
  CONTRACT_FIELDS, claimLegacyConsumption, buildJiraTicketCreateRequest, hasCapability, hasValidContract,
  isSubIssue, issueUrlMatches, liveCreateMetadataError, missingCreateMetadata, previewId, previewPayload, searchRequest, trustedSiteOrigin, validSiteOrigin,
  classifyCreateFailure, unsentInputFields,
} from "./jira-ticket-create-workflow.mjs";

// RPL-286 묶음 생성: 기존 단건 프로토콜(검색 → Preview → 승인 → Create → 검증)을 N건으로 확장한다.
// 단건·G3 Target 경로는 건드리지 않는다. 묶음은 레거시(비 Target) 자식만 지원한다.
const MAX_BUNDLE = 20;

function blocked(state, reason, extra = {}) {
  Object.assign(state.report, { approval_status: "blocked", create_attempted: state.report.create_attempted, allowed_next_step: reason, ...extra });
  return { state, report: state.report, required_action: null };
}

function baseReport(items) {
  return {
    bundle: true, search_attempted: false, search_tool_call_count: 0, approval_status: "not_requested",
    create_attempted: false, create_call_count: 0, mutation_status: "0", automatic_retry: false,
    verification_status: "not_verifiable", allowed_next_step: "Review the bundle", write_evidence: [],
    items: items.map((item, index) => ({ index, summary: item.contract?.Summary ?? null, status: "pending" })),
    created: [], failed: [], possibly_applied: [], not_attempted: [], skipped: [],
  };
}

/** 한 자식의 사전 검증. 문제가 있으면 사유 문자열, 없으면 null. */
function itemProblem(item) {
  const { contract, metadata } = item ?? {};
  if (!contract || !metadata) return "contract/metadata 누락";
  if (metadata.target_create != null) return "묶음 생성은 G3 Target Create를 지원하지 않는다";
  // §8.3 요청을 Legacy Create로 대체하지 않는다(SKILL E.2). 묶음은 §8.3 경로를 지원하지 않으므로 Preview 이전에 막는다.
  if (metadata.task_83 != null) return "묶음 생성은 §8.3 경로를 지원하지 않는다";
  const missing = missingCreateMetadata(contract, metadata);
  if (missing.length) return `누락 Metadata: ${missing.join(", ")}`;
  // RPL-569: 묶음 자식도 Search 전에 실제 Create Metadata 증거를 요구한다(Legacy 단건과 같은 규칙).
  const liveProblem = liveCreateMetadataError(metadata);
  if (liveProblem) return liveProblem;
  if (!hasValidContract(contract)) return "Ticket Contract 검증 실패";
  if (metadata.project !== "RPL") return "Project가 RPL이 아니다";
  if (metadata.parent != null && !(typeof metadata.parent === "string" && /^RPL-[0-9]+$/.test(metadata.parent))) return "상위 이슈 키 형식 오류";
  if (isSubIssue(metadata) && metadata.parent == null) return "하위 작업에 상위 이슈 키 없음";
  return null;
}

export function beginJiraTicketBundle(input) {
  const items = Array.isArray(input.items) ? input.items : [];
  const state = {
    bundle: true, runtime: input.runtime, items, capabilities: input.capabilities ?? {},
    runtime_evidence: input.runtime_evidence ?? {}, report: baseReport(items), attempt_id: randomUUID(),
  };
  if (items.length < 1 || items.length > MAX_BUNDLE) return blocked(state, `묶음은 1~${MAX_BUNDLE}건이어야 한다`);
  const problems = [];
  const seen = new Set();
  items.forEach((item, index) => {
    const problem = itemProblem(item);
    if (problem) problems.push({ index, reason: problem });
    const key = `${item?.contract?.Summary}|${item?.metadata?.parent ?? ""}`;
    if (seen.has(key)) problems.push({ index, reason: "같은 묶음 안에 동일 Summary·Parent 중복" });
    seen.add(key);
  });
  if (problems.length) return blocked(state, "Preview 이전 중단(Create 0): 누락·오류 항목 보완", { item_problems: problems, missing_metadata_items: problems });
  if (!hasCapability(state, "jira.search")) return blocked(state, "Connect Jira MCP/Plugin or review the bundle manually");
  state.report.search_attempted = true;
  return { state, report: state.report, required_action: {
    type: "jira.bundle_search_required",
    request: { project: "RPL", items: items.map((item, index) => ({ index, ...searchRequest(item.contract, item.metadata) })) },
  } };
}

/** 묶음 전체에 대한 검색 1회의 결과. 자식별 verdict를 확정하고 Preview를 낸다. */
export function applyJiraBundleSearchResult(state, search) {
  if (state.stage || state.search) return blocked(state, "이미 진행된 묶음은 다시 검색·발행하지 않는다. 새 요청으로 새 Preview를 만든다");
  const n = state.items.length;
  const results = search?.results;
  const wellFormed = search?.tool_call_count === 1 && Array.isArray(results) && results.length === n
    && results.every((r, i) => r?.index === i);
  state.report.search_tool_call_count = search?.tool_call_count ?? 0;
  if (!wellFormed) return blocked(state, "묶음 검색 증거가 불충분하다(Not Verifiable). Create 0", { duplicate_status: "unknown" });
  state.search = search;
  const verdicts = results.map((r, i) => {
    const parent = state.items[i].metadata.parent ?? null;
    if (r.status === "none") return { verdict: "none", action: "create" };
    if (r.status === "exact_duplicate") {
      const issue = r.issue;
      const sameParent = issue != null && Object.hasOwn(issue, "parent") && issue.parent !== undefined && (issue.parent ?? null) === parent;
      return sameParent ? { verdict: "exact", action: "skip_reuse", reuse_candidate: issue }
        : { verdict: "similar", action: "needs_decision", reuse_candidate: issue ?? null };
    }
    if (r.status === "similar") return { verdict: "similar", action: "needs_decision", reuse_candidate: r.issue ?? null };
    return { verdict: "unclear", action: "needs_decision" };
  });
  state.report.items.forEach((entry, i) => {
    entry.duplicate_verdict = verdicts[i].verdict;
    if (verdicts[i].action !== "create") {
      entry.status = verdicts[i].action === "skip_reuse" ? "skipped_exact_duplicate" : "needs_human_decision";
      entry.reuse_candidate = verdicts[i].reuse_candidate ?? null;
      state.report.skipped.push({ index: i, summary: entry.summary, status: entry.status, reuse_candidate: entry.reuse_candidate });
    }
  });
  if (!verdicts.some((v) => v.action === "create")) return blocked(state, "Create할 자식이 없다(모두 중복·판단 필요). Create 0", { duplicate_status: "decision_required" });
  if (!hasCapability(state, "jira.create")) return blocked(state, "Connect Jira Create capability before approving a bundle Preview");
  if (!validSiteOrigin(state.runtime_evidence.jira_site_origin)) return blocked(state, "Verify the Jira Site Origin before approving a bundle Preview");
  state.verdicts = verdicts;
  state.preview = bundlePayload(state);
  state.preview_id = previewId(state.preview);
  state.report.preview_id = state.preview_id;
  state.preview_status = "published";
  return { state, report: state.report, required_action: { type: "bundle_preview_required", preview_id: state.preview_id, preview: state.preview } };
}

/** 정규 묶음 Preview. 자식별 단건 Preview Payload + 중복 verdict + 실행 여부. */
function bundlePayload(state) {
  return {
    kind: "jira_ticket_bundle_v1",
    items: state.items.map((item, index) => {
      const itemState = { contract: item.contract, metadata: item.metadata, runtime: state.runtime,
        capabilities: state.capabilities, runtime_evidence: state.runtime_evidence, attempt_id: state.attempt_id };
      return { index, action: state.verdicts[index].action, verdict: state.verdicts[index].verdict,
        payload: previewPayload(itemState, state.search.results[index]) };
    }),
  };
}

export function applyJiraBundleApproval(state, approval) {
  if (state.stage || state.preview_status === "consumed") return blocked(state, "이미 승인·사용된 묶음 Preview는 재사용하지 않는다");
  if (state.preview_status !== "published" || !state.preview) return blocked(state, "발행되지 않은 Preview는 승인할 수 없다", { approval_status: "stale_or_missing" });
  if (approval?.status === "pending") return blocked(state, "Obtain explicit approval for this bundle Preview", { approval_status: "pending" });
  if (approval?.status === "rejected") return blocked(state, "Keep the preview without creating Jira Issues", { approval_status: "rejected" });
  // RPL-225: 묶음은 standing_scope 근거를 받지 않는다(정본 §8.3 단건 task_83 경로 밖). 건별 Preview 승인만 허가한다.
  if (approval?.authority !== undefined || approval?.source !== undefined || approval?.authority_ref !== undefined) return blocked(state, "묶음 생성은 standing_scope 근거를 지원하지 않는다. 자식별 Preview 승인을 받는다", { approval_status: "blocked" });
  let current = null;
  try { current = previewId(bundlePayload(state)); } catch { /* fail closed below */ }
  const stored = previewId(state.preview);
  if (approval?.status !== "approved" || !approval.preview_id || approval.preview_id !== state.preview_id
    || approval.preview_id !== current || stored !== current) {
    return blocked(state, "현재 묶음 Preview를 다시 승인", { approval_status: "stale_or_missing" });
  }
  // RPL-569: 승인 시점에 Create 자식 각각의 증거가 아직 유효한지 다시 확인한다(시간 경과 만료 포함). 소비 원장 claim 전에 막는다.
  for (const entry of state.preview.items) {
    if (entry.action !== "create") continue;
    const problem = liveCreateMetadataError(state.items[entry.index]?.metadata);
    if (problem) return blocked(state, `${problem} (Create 직전 재확인 실패, 묶음 #${entry.index})`, { approval_status: "blocked" });
  }
  const claim = claimLegacyConsumption(state, state.preview_id);
  if (claim !== "claimed") return blocked(state, claim === "consumed"
    ? "이미 Create 허가에 쓰인 묶음 Preview다(소비 원장). 새 요청으로 새 Preview를 만든다"
    : "소비 원장을 확인할 수 없어 Create를 허가하지 않는다(fail-closed)");
  state.report.approval_status = "approved";
  state.preview_status = "consumed";
  state.approved_snapshot = JSON.parse(JSON.stringify(state.preview));
  state.items.forEach((item, i) => {
    const unsent = unsentInputFields(item.metadata);
    if (unsent.length && state.verdicts[i].action === "create") state.report.items[i].fields_not_sent = unsent;
  });
  state.stage = "await_create";
  state.cursor = -1;
  return nextCreate(state);
}

function nextCreate(state) {
  const snap = state.approved_snapshot.items;
  let i = state.cursor + 1;
  while (i < snap.length && snap[i].action !== "create") i++;
  if (i >= snap.length) {
    state.stage = "completed";
    const r = state.report;
    r.verification_status = r.created.length ? "verified" : "not_verifiable";
    r.allowed_next_step = "Report created keys and skipped items, then stop";
    return { state, report: r, required_action: null };
  }
  // Create 요청을 낼 때마다 (preview_id, attempt_id, bundle_index) 원장 기록을 배타 생성한다.
  // 예전 상태를 다시 넣어 같은 자식의 Create를 또 내는 경로를 막는다(fail-closed).
  const claim = claimLegacyConsumption(state, `${state.preview_id}#bundle-child-${i}`);
  if (claim !== "claimed") {
    const r = state.report;
    snap.forEach((x, j) => {
      if (j >= i && x.action === "create" && r.items[j].status === "pending") {
        r.items[j].status = "not_attempted";
        r.not_attempted.push({ index: j, summary: r.items[j].summary });
      }
    });
    state.stage = "stopped";
    r.verification_status = "not_verifiable";
    r.allowed_next_step = claim === "consumed"
      ? "이 자식의 Create 요청은 이미 나갔다(소비 원장). 재적재·재실행으로 다시 만들지 않는다. 중복 검색부터 새로 시작"
      : "소비 원장을 확인할 수 없어 Create를 내지 않는다(fail-closed). 원장 경로와 권한 확인 후 중복 검색부터 새로 시작";
    return { state, report: r, required_action: null };
  }
  state.cursor = i;
  return { state, report: state.report, required_action: {
    type: "jira.create_required", bundle_index: i, preview_id: state.preview_id,
    request: buildJiraTicketCreateRequest(snap[i].payload),
  } };
}

function stopAfterFailure(state, entryPatch, bucket) {
  const r = state.report;
  const i = state.cursor;
  Object.assign(r.items[i], entryPatch);
  r[bucket].push({ index: i, summary: r.items[i].summary, ...entryPatch });
  // 첫 실패 뒤의 자식은 시도하지 않는다. 자동 재시도 없음 — 다음 실행은 중복 검색부터 시작한다.
  state.approved_snapshot.items.forEach((s, j) => {
    if (j > i && s.action === "create") {
      r.items[j].status = "not_attempted";
      r.not_attempted.push({ index: j, summary: r.items[j].summary });
    }
  });
  state.stage = "stopped";
  r.verification_status = "not_verifiable";
  r.automatic_retry = false;
  r.allowed_next_step = "자동 재시도 없음. 같은 조건으로 Jira 중복 검색부터 새로 시작해 생성 여부를 확인";
  return { state, report: r, required_action: null };
}

export function applyJiraBundleCreateResult(state, raw) {
  const r = state.report;
  if (state.stage !== "await_create" || !state.approved_snapshot || previewId(state.approved_snapshot) !== state.preview_id) {
    r.write_evidence.push(`Late or unexpected Create result refused (${raw?.kind ?? "unknown"})`);
    return { state, report: r, required_action: null };
  }
  const i = state.cursor;
  const snap = state.approved_snapshot.items[i];
  if (snap?.action !== "create" || r.items[i].status !== "pending") return stopAfterFailure(state, { status: "possibly_applied", reason: "Create 상태 불일치" }, "possibly_applied");
  r.create_attempted = true;
  if (raw?.kind === "rejected_before_call" && raw.tool_call_count === 0 && raw.mutation_status === "not_started") {
    r.write_evidence.push(`#${i} Create tool calls: 0 (rejected before the Jira call)`);
    return stopAfterFailure(state, { status: "failed", reason: "Jira 호출 전 거부(변경 0)", mutation: "0" }, "failed");
  }
  // 호출이 있었을 수 있으므로 최소 1회로 센다. 증거 문자열에도 같은 값을 쓴다.
  const counted = Number.isInteger(raw?.tool_call_count) && raw.tool_call_count > 0 ? raw.tool_call_count : 1;
  r.create_call_count += counted;
  r.write_evidence.push(`#${i} Create tool calls: ${counted}`);
  const payload = snap.payload;
  const verified = raw?.kind === "created" && raw.tool_call_count === 1 && /^RPL-[1-9][0-9]*$/.test(raw.key ?? "")
    && raw.project === "RPL" && raw.summary === payload.contract.Summary
    && issueUrlMatches(raw.url, trustedSiteOrigin(state.runtime_evidence), raw.key);
  if (!verified) {
    const failure = classifyCreateFailure(raw);
    r.mutation_status = "possibly_applied";
    return stopAfterFailure(state, { status: "possibly_applied", reason: "Create 결과 미검증(Key/URL/Summary 불일치 또는 응답 없음)",
      partial_key: raw?.key ?? null, partial_url: raw?.url ?? null, ...(failure ? { create_failure: failure } : {}) }, "possibly_applied");
  }
  r.mutation_status = "applied";
  Object.assign(r.items[i], { status: "created", key: raw.key, url: raw.url });
  r.created.push({ index: i, summary: r.items[i].summary, key: raw.key, url: raw.url });
  return nextCreate(state);
}

export function handleJiraTicketBundleInput(input) {
  switch (input?.event) {
    case "bundle_start": return beginJiraTicketBundle(input);
    case "bundle_search_result": return applyJiraBundleSearchResult(input.state, input.result);
    case "bundle_approval": return applyJiraBundleApproval(input.state, input.approval);
    case "bundle_create_result": return applyJiraBundleCreateResult(input.state, input.result);
    default: throw new Error("unknown bundle event");
  }
}
export { MAX_BUNDLE, CONTRACT_FIELDS };
