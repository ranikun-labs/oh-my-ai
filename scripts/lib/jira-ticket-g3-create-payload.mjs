function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Build the site-independent Jira Create tool payload. This is formatting only:
 * callers must not treat it as Gate authorization or a verified runtime session.
 */
export function buildG3JiraCreateToolPayload(request, localizedIssueTypeName) {
  if (!request || typeof request !== "object" || Array.isArray(request)
    || request.project !== "RPL" || !nonEmpty(localizedIssueTypeName)
    || !nonEmpty(request.summary) || !nonEmpty(request.description))
    throw new Error("cannot build a Jira Create payload from an incomplete G3 request");
  const additionalFields = {
    ...(nonEmpty(request.priority) ? { priority: { name: request.priority } } : {}),
    ...(Array.isArray(request.labels) && request.labels.length > 0 ? { labels: [...request.labels] } : {}),
    // The signed parent must reach Jira; otherwise Create makes an orphan issue.
    ...(nonEmpty(request.parent) ? { parent: { key: request.parent } } : {}),
    ...(request.fields ?? {}),
  };
  return {
    projectKey: request.project,
    issueTypeName: localizedIssueTypeName,
    summary: request.summary,
    description: request.description,
    ...(nonEmpty(request.assignee) ? { assignee_account_id: request.assignee } : {}),
    additional_fields: additionalFields,
  };
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Pre-call check: the payload Jira would receive must carry every field the Owner
 * approved. Returns the first mismatch label, or null when the payload is faithful.
 */
export function g3PayloadMismatch(request, payload) {
  if (!request || !payload) return "missing request or payload";
  if (payload.projectKey !== request.project) return "project";
  if (payload.summary !== request.summary) return "summary";
  if (payload.description !== request.description) return "description";
  if (nonEmpty(request.assignee)
    ? payload.assignee_account_id !== request.assignee
    : Object.hasOwn(payload, "assignee_account_id")) return "assignee";
  const expected = {
    ...(nonEmpty(request.priority) ? { priority: { name: request.priority } } : {}),
    ...(Array.isArray(request.labels) && request.labels.length > 0 ? { labels: [...request.labels] } : {}),
    ...(nonEmpty(request.parent) ? { parent: { key: request.parent } } : {}),
    ...(request.fields ?? {}),
  };
  const actual = payload.additional_fields ?? {};
  const names = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const name of names) {
    if (!Object.hasOwn(expected, name) || !Object.hasOwn(actual, name)) return name;
    if (stableJson(expected[name]) !== stableJson(actual[name])) return name;
  }
  return null;
}
