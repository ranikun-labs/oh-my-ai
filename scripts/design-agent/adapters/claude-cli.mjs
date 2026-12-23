// 범용 후보: Claude Code CLI를 AI 호출 계약(ai-step.mjs)에 맞추는 유일한 전용 파일. 디자인 지식 없음.
// 비용 한도는 호출이 끝난 뒤에 멈추므로 상한보다 한 번 호출분만큼 더 쓸 수 있다.
import fs from "node:fs";
import path from "node:path";
import { runProcess } from "../process.mjs";

export function buildArgs({ model, effort, maxUsd, schema, allowedTools }) {
  return [
    "-p", "--model", model, ...(effort ? ["--effort", effort] : []),
    "--setting-sources", "", "--strict-mcp-config", "--restricted",
    "--permission-mode", "acceptEdits", "--no-session-persistence",
    "--max-budget-usd", String(maxUsd), "--output-format", "stream-json", "--verbose",
    ...(schema ? ["--json-schema", JSON.stringify(schema)] : []),
    "--tools", allowedTools.join(","),
  ];
}

/** 한 줄에 사건 하나인 출력. 한 줄이라도 깨졌으면 도구 기록 전체를 믿지 않는다(events는 null). */
function parseStream(stdout) {
  const events = [];
  let broken = false;
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    try { events.push(JSON.parse(line)); } catch { broken = true; }
  }
  return { result: events.findLast(event => event?.type === "result") ?? null, events: broken ? null : events };
}

/**
 * 성공한 읽기만 모은다: 읽기 요청과 짝이 맞는 응답이 오류가 아니고 이미지가 실제로 담겨 있어야 한다.
 * 범위를 지정한 부분 읽기, 폴더 밖 경로, 하위 작업의 읽기는 세지 않는다.
 */
function readImages(events, workDir) {
  if (!events) return null;
  const base = fs.realpathSync(workDir);
  const asked = new Map(), read = new Set();
  for (const event of events) {
    if (event?.parent_tool_use_id || !Array.isArray(event?.message?.content)) continue;
    for (const block of event.message.content) {
      if (event.type === "assistant" && block?.type === "tool_use" && block.name === "Read") {
        const { file_path: file, ...rest } = block.input ?? {};
        const name = typeof file === "string" && Object.keys(rest).length === 0 ? path.relative(base, path.resolve(base, file)) : "";
        if (name !== "" && name !== ".." && !name.startsWith(`..${path.sep}`) && !path.isAbsolute(name)) asked.set(block.id, name);
      }
      if (event.type === "user" && block?.type === "tool_result" && block.is_error !== true && asked.has(block.tool_use_id)
        && Array.isArray(block.content) && block.content.some(item => item?.type === "image" && item.source?.data)) read.add(asked.get(block.tool_use_id));
    }
  }
  return [...read].sort();
}

export function classify(run, { schema, workDir }) {
  const base = { output: null, servedModels: [], costUsd: null, ms: run.ms, denials: 0, readFiles: null, treeConfirmed: run.treeConfirmed };
  if (run.spawnError) return { ...base, status: "FAILED", reason: `spawn:${run.spawnError}`, costUsd: 0 };
  // 시간 초과는 결과가 출력됐더라도 성공으로 보지 않는다.
  if (run.timedOut) return { ...base, status: "UNKNOWN", reason: "timeout" };
  if (run.overflow) return { ...base, status: "UNKNOWN", reason: "output_too_large" };
  const { result, events } = parseStream(run.stdout);
  if (result === null) return { ...base, status: "UNKNOWN", reason: "result_unreadable" };
  const seen = {
    ...base,
    servedModels: Object.keys(result.modelUsage ?? {}),
    costUsd: typeof result.total_cost_usd === "number" ? result.total_cost_usd : null,
    denials: Array.isArray(result.permission_denials) ? result.permission_denials.length : 0,
    readFiles: readImages(events, workDir),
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
