// 범용 후보: Claude Code CLI를 AI 호출 계약(ai-step.mjs)에 맞추는 유일한 전용 파일. 디자인 지식 없음.
// 비용 한도는 호출이 끝난 뒤에 멈추므로 상한보다 한 번 호출분만큼 더 쓸 수 있다.
import { runProcess } from "../process.mjs";

export function buildArgs({ model, effort, maxUsd, schema, allowedTools }) {
  return [
    "-p", "--model", model, ...(effort ? ["--effort", effort] : []),
    "--setting-sources", "", "--strict-mcp-config", "--restricted",
    "--permission-mode", "acceptEdits", "--no-session-persistence",
    "--max-budget-usd", String(maxUsd), "--output-format", "json",
    ...(schema ? ["--json-schema", JSON.stringify(schema)] : []),
    "--tools", allowedTools.join(","),
  ];
}

export function classify(run, { schema }) {
  const base = { output: null, servedModels: [], costUsd: null, ms: run.ms, denials: 0, treeConfirmed: run.treeConfirmed };
  if (run.spawnError) return { ...base, status: "FAILED", reason: `spawn:${run.spawnError}`, costUsd: 0 };
  // 시간 초과는 결과가 출력됐더라도 성공으로 보지 않는다.
  if (run.timedOut) return { ...base, status: "UNKNOWN", reason: "timeout" };
  if (run.overflow) return { ...base, status: "UNKNOWN", reason: "output_too_large" };
  let result;
  try { result = JSON.parse(run.stdout); } catch { result = null; }
  if (result === null || typeof result !== "object" || result.type !== "result") {
    return { ...base, status: "UNKNOWN", reason: "result_unreadable" };
  }
  const seen = {
    ...base,
    servedModels: Object.keys(result.modelUsage ?? {}),
    costUsd: typeof result.total_cost_usd === "number" ? result.total_cost_usd : null,
    denials: Array.isArray(result.permission_denials) ? result.permission_denials.length : 0,
  };
  const as = (status, reason, output = null) => ({ ...seen, status, reason, output });
  if (result.subtype === "error_max_budget_usd") return as("BUDGET", "call_budget_exceeded");
  if ([401, 403, 429].includes(result.api_error_status)) return as("DENIED", `api_${result.api_error_status}`);
  if (seen.denials > 0) return as("DENIED", "permission_denied");
  if (result.subtype === "error_max_structured_output_retries") return as("FORMAT_ERROR", "schema_not_met");
  if (result.is_error !== false || result.subtype !== "success" || run.exitCode !== 0) {
    return as("FAILED", `cli_error:${String(result.subtype ?? "none").slice(0, 60)}:exit_${run.exitCode}`);
  }
  if (result.stop_reason === "refusal") return as("FAILED", "refusal");
  if (result.stop_reason === "max_tokens") return as("FORMAT_ERROR", "max_tokens");
  if (!schema) return as("OK", null, typeof result.result === "string" ? result.result : "");
  const output = result.structured_output;
  if (output === null || typeof output !== "object") return as("FORMAT_ERROR", "structured_output_missing");
  return as("OK", null, output);
}

export function createClaudeCliAdapter({ executable = process.env.OH_MY_AI_CLAUDE_BIN || "claude", env = process.env } = {}) {
  return {
    id: "claude-cli",
    async run(request) {
      const childEnv = { ...env };
      if (request.maxOutputTokens) childEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(request.maxOutputTokens);
      const run = await runProcess(executable, buildArgs(request), {
        cwd: request.workDir, env: childEnv, input: request.prompt, timeoutMs: request.timeoutMs,
      });
      return { ...classify(run, request), requestedModel: request.model };
    },
  };
}
