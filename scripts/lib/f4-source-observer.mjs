// RPL-168 follow-up: read-only source observer for F4 auto-continue. It turns Jira issue state, GitHub PR state,
// check runs and Owner approval comments into the refresh shape that createF4ScopePreservingCheckpoint validates.
// It writes nothing and contains no network code: every read goes through an injected reader (gh api / Jira REST
// wrappers supplied by the caller). Fail-closed: a row that cannot be read is omitted from observations and the
// refresh becomes PARTIAL_DISCOVERY with a null revision, so the checkpoint keeps its prior status instead of
// guessing READY or DONE.
import { createHash } from "node:crypto";

const SHA = /^[0-9a-f]{40}$/i;
const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
const sha = value => createHash("sha256").update(value).digest("hex");

// 401/403 -> PERMISSION. 404 -> UNKNOWN (hidden and missing look the same). 429/5xx -> SOURCE_FAILURE.
// No HTTP status (transport error) -> NETWORK.
export function classifyReaderError(error) {
  const status = Number(error?.status ?? error?.statusCode);
  if (status === 401 || status === 403) return "PERMISSION";
  if (status === 404) return "UNKNOWN";
  if (status === 429 || status >= 500) return "SOURCE_FAILURE";
  return "NETWORK";
}

/**
 * deps:
 *   approvedScope          RPL-120 scope; requiredSources[0] is the observation source (see note below)
 *   readJiraIssue          async (jiraKey) => raw Jira issue  ({fields: {updated, status: {statusCategory: {key}}}})
 *   readJiraComments       async (jiraKey) => raw comments    ({comments: [{id, author: {accountId}, body}], total?})
 *   prForTask              async (taskId) => {number} | null  (null = no PR yet)
 *   readGitHubPull         async (number) => raw pull         ({state, merged, head: {sha}})
 *   readGitHubChecks       async (sha) => raw check runs      ({check_runs: [{name, status, conclusion}], total_count?})
 *   ownerAccountId         the Owner's Jira accountId; only its comments can approve
 *   approvalPattern        RegExp matched against the comment text
 *   verifiedApprovalId     optional (taskId) => string|null. RPL-229 goal mode: the id of an approval that was verified
 *                          elsewhere. When given, comments are not read and cannot approve anything.
 *   readPriorRevision      optional async () => revision|null. Use it after a restart, when the in-memory
 *                          last revision is gone. Default: the revision this observer last returned.
 *
 * Returns async ({taskId}) => refresh. The refresh is always FULL_SOURCE: the projection marks the source
 * COMPLETE only when every approved item was read, so the observer never reports a partial slice as complete.
 *
 * Note on sourceUri: the projection pins approvedScope.source.revision and rejects any refresh of that URI with a
 * different revision. A changing revision therefore cannot be recorded there, so observations are filed under
 * requiredSources[0] instead.
 */
export function createF4SourceObserver(deps = {}) {
  const { approvedScope, readJiraIssue, readJiraComments, prForTask, readGitHubPull, readGitHubChecks,
    ownerAccountId, approvalPattern, readPriorRevision, verifiedApprovalId } = deps;
  if (!approvedScope || !Array.isArray(approvedScope.requiredSources) || approvedScope.requiredSources.length === 0) {
    throw new TypeError("approvedScope.requiredSources[0] must name the Jira/GitHub observation source");
  }
  for (const [name, fn] of Object.entries({ readJiraIssue, readJiraComments, prForTask, readGitHubPull, readGitHubChecks })) {
    if (typeof fn !== "function") throw new TypeError(`${name} must be a function`);
  }
  if (!nonEmpty(ownerAccountId)) throw new TypeError("ownerAccountId is required");
  if (!(approvalPattern instanceof RegExp)) throw new TypeError("approvalPattern must be a RegExp");
  if (readPriorRevision !== undefined && typeof readPriorRevision !== "function") {
    throw new TypeError("readPriorRevision must be a function when provided");
  }

  if (verifiedApprovalId !== undefined && typeof verifiedApprovalId !== "function") {
    throw new TypeError("verifiedApprovalId must be a function when provided");
  }

  const sourceUri = approvedScope.requiredSources[0].uri;
  // A global or sticky flag would make .test() stateful across items; strip them.
  const pattern = new RegExp(approvalPattern.source, approvalPattern.flags.replace(/[gy]/g, ""));
  let lastRevision = null;

  async function observeItem(item) {
    const jiraKey = nonEmpty(item.primaryJira) ? item.primaryJira : item.id;
    const unknown = { ok: false, reason: "UNKNOWN" };
    try {
      const issue = await readJiraIssue(jiraKey);
      const updated = issue?.fields?.updated;
      const category = issue?.fields?.status?.statusCategory?.key;
      if (!nonEmpty(updated) || !nonEmpty(category)) return unknown;

      let approvalIds;
      if (verifiedApprovalId) {
        const id = verifiedApprovalId(item.id);
        approvalIds = nonEmpty(id) ? [id] : [];
      } else {
        const comments = await readJiraComments(jiraKey);
        const list = Array.isArray(comments) ? comments : comments?.comments;
        if (!Array.isArray(list)) return unknown;
        if (!Array.isArray(comments) && Number.isSafeInteger(comments.total) && list.length < comments.total) {
          return { ok: false, reason: "PAGINATION" };
        }
        approvalIds = list
          .filter(c => c?.id != null && c?.author?.accountId === ownerAccountId && pattern.test(flattenText(c.body)))
          .map(c => String(c.id))
          .sort();
      }

      let pr = null;
      let checksGreen = false;
      const ref = await prForTask(item.id);
      if (ref !== null) {
        if (!Number.isSafeInteger(ref?.number) || ref.number <= 0) return unknown;
        const raw = await readGitHubPull(ref.number);
        const head = raw?.head?.sha;
        if (typeof raw?.merged !== "boolean" || typeof raw?.state !== "string" || !SHA.test(head ?? "")) {
          return unknown;
        }
        const runs = await readGitHubChecks(head);
        const runList = Array.isArray(runs) ? runs : runs?.check_runs;
        if (!Array.isArray(runList)) return unknown;
        if (!Array.isArray(runs) && Number.isSafeInteger(runs.total_count) && runList.length < runs.total_count) {
          return { ok: false, reason: "PAGINATION" };
        }
        // No check runs = nothing proves success, so it is never green (fail closed).
        const checks = runList
          .map(run => ({ name: String(run?.name ?? ""), status: String(run?.status ?? ""),
            conclusion: run?.conclusion ?? null }))
          .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
        checksGreen = checks.length > 0 && checks.every(run => run.status === "completed" && run.conclusion === "success");
        pr = { number: ref.number, state: raw.state, merged: raw.merged, head: head.toLowerCase(), checks };
      }

      const jiraDone = category === "done";
      const prMerged = pr?.merged === true;
      // A merged PR with non-green checks, or a closed unmerged PR, blocks READY.
      const blocking = pr !== null && (prMerged ? !checksGreen : pr.state === "closed");
      const status = jiraDone && prMerged && checksGreen ? "DONE"
        : !jiraDone && approvalIds.length > 0 && !blocking ? "READY"
          : "WAITING";
      return { ok: true, status, fact: { id: item.id, jiraUpdated: updated, jiraCategory: category, approvalIds, pr } };
    } catch (error) {
      return { ok: false, reason: classifyReaderError(error) };
    }
  }

  return async function observeSource() {
    const expectedPriorRevision = (readPriorRevision ? await readPriorRevision() : lastRevision) ?? null;
    const observations = [];
    const facts = [];
    const reasons = new Set();
    for (const item of approvedScope.items) {
      const outcome = await observeItem(item);
      if (!outcome.ok) { reasons.add(outcome.reason); continue; }
      observations.push({ id: item.id, status: outcome.status });
      facts.push(outcome.fact);
    }
    const complete = reasons.size === 0;
    // Revision = hash of every fact the statuses were derived from, in approved-scope order, so any change in
    // Jira update time, approvals, PR head SHA, PR state or check conclusions yields a new revision.
    const sourceRevision = complete ? `f4obs/${sha(JSON.stringify(facts)).slice(0, 40)}` : null;
    lastRevision = sourceRevision;
    return {
      sourceUri,
      sourceRevision,
      expectedPriorRevision,
      refreshScope: "FULL_SOURCE",
      coverage: complete ? "COMPLETE" : "PARTIAL_DISCOVERY",
      partialReasons: [...reasons],
      observations,
    };
  };
}

// Jira ADF bodies are trees of {type, text, content[]}; plain-string bodies pass through.
function flattenText(body, depth = 0) {
  if (typeof body === "string") return body;
  if (body === null || typeof body !== "object" || depth > 50) return "";
  if (typeof body.text === "string") return body.text;
  const children = Array.isArray(body) ? body : body.content;
  return Array.isArray(children) ? children.map(child => flattenText(child, depth + 1)).join("\n") : "";
}
