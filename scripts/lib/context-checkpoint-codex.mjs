import {
  SESSION_END_GIT_BUDGET_MS,
  hookGitBudgetMs,
  checkpointStatus,
  notifyUnresolvedCheckpoint,
  recordCheckpointActivity,
} from "./context-checkpoint-state.mjs";

const FILE_MUTATION_TOOLS = new Set(["apply_patch"]);

export function handleCodexCheckpointHook(eventName, rawInput, options = {}) {
  const event = parseEvent(rawInput);
  if (!event) {
    return unavailableOutput(eventName, "hook_payload_unavailable");
  }
  if (eventName === "UserPromptSubmit" && !isExplicitHandoffInvocation(event.prompt)) {
    return {};
  }
  if (event.hook_event_name !== eventName) {
    return unavailableOutput(eventName, "hook_payload_unavailable");
  }

  if (eventName === "PostToolUse") {
    return handlePostToolUse(event, options);
  }
  if (eventName === "UserPromptSubmit") {
    return handleUserPromptSubmit(event, options);
  }
  if (eventName === "SessionEnd") {
    // Codex SessionEnd is advisory and cannot steer the closing thread.
    // Activity is persisted at PostToolUse/UserPromptSubmit time.
    checkpointStatus({
      cwd: event.cwd,
      env: options.env,
      gitBudgetMs: SESSION_END_GIT_BUDGET_MS,
    });
    return {};
  }
  if (eventName === "SessionStart") {
    const notification = notifyUnresolvedCheckpoint({
      cwd: event.cwd,
      runtime: "codex",
      sessionId: event.session_id,
      boundaryKind: "SessionStart",
      env: options.env,
      gitBudgetMs: hookGitBudgetMs(options.env),
    });
    if (notification.parent_scan) {
      const message = parentScanMessage(notification);
      return message ? { systemMessage: message, additionalContext: message } : {};
    }
    if (notification.availability !== "available") {
      return unavailableOutput(eventName, notification.reason_code);
    }
    if (!notification.notify) return {};
    const message = unresolvedMessage(notification.prior_unresolved_count, notification.repository_name);
    return { systemMessage: message, additionalContext: message };
  }
  return unavailableOutput(eventName, "unsupported_hook_event");
}

function handlePostToolUse(event, options) {
  const signalKind = activitySignal(event);
  if (!signalKind) return {};
  const result = recordCheckpointActivity({
    cwd: event.cwd,
    runtime: "codex",
    sessionId: event.session_id,
    eventId: event.tool_use_id,
    signalKind,
    env: options.env,
    gitBudgetMs: hookGitBudgetMs(options.env),
  });
  return result.availability === "available"
    ? {}
    : unavailableOutput("PostToolUse", result.reason_code);
}

function handleUserPromptSubmit(event, options) {
  const result = recordCheckpointActivity({
    cwd: event.cwd,
    runtime: "codex",
    sessionId: event.session_id,
    eventId: event.turn_id,
    signalKind: "explicit_handoff_boundary",
    env: options.env,
    gitBudgetMs: hookGitBudgetMs(options.env),
  });
  return result.availability === "available"
    ? {}
    : unavailableOutput("UserPromptSubmit", result.reason_code);
}

function activitySignal(event) {
  if (FILE_MUTATION_TOOLS.has(event.tool_name)) return "file_mutation";
  if (event.tool_name !== "Bash") return "";
  const command = typeof event.tool_input?.command === "string"
    ? event.tool_input.command
    : "";
  return isValidationCommand(command) ? "validation_run" : "";
}

function isValidationCommand(command) {
  if (!command || command.length > 64 * 1024) return false;
  return /(?:^|&&|\|\||;|\n)\s*(?:make\s+test(?:[-A-Za-z0-9_]*)?\b|npm\s+(?:run\s+)?test\b|pnpm\s+(?:run\s+)?test\b|yarn\s+test\b|node\s+--test\b|pytest\b|python(?:3)?\s+-m\s+pytest\b|go\s+test\b|cargo\s+test\b|mvnw?\s+.*\btest\b|gradlew?\s+.*\btest\b)/m.test(command);
}

function isExplicitHandoffInvocation(prompt) {
  if (typeof prompt !== "string" || prompt.length > 64 * 1024) return false;
  return /^\s*(?:\$|\/)handoff(?:\s|$)/i.test(prompt);
}

function parseEvent(rawInput) {
  try {
    const parsed = JSON.parse(String(rawInput || ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function unavailableOutput(eventName, reasonCode) {
  const message = [
    "Context Checkpoint 상태를 확인할 수 없습니다.",
    `availability: unavailable (${reasonCode || "unknown"})`,
    "현재 작업은 계속할 수 있으며, 필요하면 Manual Context Checkpoint를 진행하세요.",
  ].join("\n");
  return {
    systemMessage: message,
    ...(eventName === "SessionStart" ? { additionalContext: message } : {}),
  };
}

function parentScanMessage({
  repositories,
  more_repository_count: moreCount,
  unverified_repository_count: unverifiedCount,
  other_runtime_unresolved_count: otherCount,
  notify,
  prior_unresolved_count: priorCount,
  repository_name: repositoryName,
}) {
  const labels = { review_needed: "검토 필요", clean: "정리됨" };
  const extra = [];
  if (otherCount > 0) extra.push(`다른 런타임의 미해결 Context Checkpoint: ${otherCount}개`);
  if (unverifiedCount > 0) extra.push(`확인하지 못한 하위 저장소 ${unverifiedCount}개`);
  const lines = [];
  if (repositories.length > 1) {
    lines.push(
      "상위 폴더에서 시작해 Context Checkpoint 상태를 읽었습니다.",
      "저장된 상태가 있는 하위 저장소가 여러 개라 하나를 고르지 않았습니다:",
      ...repositories.map(repo => `- ${repo.name}: ${labels[repo.checkpoint_state] || "알 수 없음"}, 미해결 ${repo.unresolved_count ?? "알 수 없음"}개`),
      moreCount > 0 ? `외 ${moreCount}개` : "",
      "확인할 저장소 폴더에서 다시 시작하세요.",
    );
  } else if (notify) {
    lines.push(unresolvedMessage(priorCount, repositoryName));
  } else if (extra.length > 0) {
    lines.push(`하위 저장소: ${repositoryName} (상위 폴더에서 시작해 읽었습니다)`);
  } else {
    return "";
  }
  lines.push(...extra);
  return lines.filter(Boolean).join("\n");
}

function unresolvedMessage(unresolvedCount, repositoryName) {
  return [
    ...(repositoryName ? [`하위 저장소: ${repositoryName} (상위 폴더에서 시작해 읽었습니다)`, ""] : []),
    "이전 작업 구간에서 Project Context 검토가 완료되지 않았습니다.",
    Number.isInteger(unresolvedCount)
      ? `미해결 Context Checkpoint: ${unresolvedCount}개`
      : "",
    "",
    "선택:",
    "- Context Checkpoint 진행",
    "- 이번에는 no_update",
    "- 현재 작업을 계속하고 나중에 검토",
    "",
    "기본 선택은 없습니다. 마지막 선택은 해결 상태가 아니며 review_needed가 유지됩니다.",
  ].filter((line, index, lines) => line || lines[index - 1] !== "").join("\n");
}
