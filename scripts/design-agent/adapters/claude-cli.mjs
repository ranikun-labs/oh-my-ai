// 범용 후보: Claude Code CLI를 AI 호출 계약(ai-step.mjs)에 맞추는 유일한 전용 파일. 디자인 지식 없음.
// 비용 한도는 호출이 끝난 뒤에 멈추므로 상한보다 한 번 호출분만큼 더 쓸 수 있다.
import fs from "node:fs";
import path from "node:path";
import { runProcess } from "../process.mjs";

/** 이 실행기가 실제 실행으로 남기는 표시와 모델 이름 형식. 공용 코드는 이 값을 받아 쓴다. */
export const RUNTIME = { id: "claude-cli", modelPattern: /^claude-[a-z0-9][a-z0-9.-]*(\[1m\])?$/ };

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

const FILE_TOOLS = ["Read", "Write", "Edit"];
const OUTSIDE = "작업 폴더 밖";

/** 작업 폴더 안이면 상대 경로, 밖이면 위치를 적지 않는다. 안의 링크가 밖을 가리켜도 밖으로 본다. */
function placeOf(file, workDir) {
  const base = fs.realpathSync(workDir);
  let target = path.resolve(base, file);
  // 없는 파일(지웠거나 여는 데 실패)은 실제로 있는 가장 가까운 폴더까지만 풀어 본다.
  for (let rest = "", at = target; ; rest = path.join(path.basename(at), rest), at = path.dirname(at)) {
    try { target = path.join(fs.realpathSync(at), rest); break; } catch { if (path.dirname(at) === at) break; }
  }
  const name = path.relative(base, target);
  return name === "" ? "." : name === ".." || name.startsWith(`..${path.sep}`) || path.isAbsolute(name) ? OUTSIDE : name.split(path.sep).join("/");
}

/**
 * 파일 도구가 연 경로와 성공 여부. 기록일 뿐 판정에 쓰지 않고, 내용은 담지 않는다. 하위 작업의 사용도 센다.
 * 줄이 깨졌거나 AI의 말이 하나도 없거나 요청과 응답의 짝이 맞지 않으면 "없음"이 아니라 "알 수 없음"(null)이다.
 */
function openedFiles(events, workDir) {
  if (!events?.some(event => event?.type === "assistant")) return null;
  const asked = new Map(), rows = new Map();
  for (const event of events) {
    if (!["assistant", "user"].includes(event?.type) || !Array.isArray(event.message?.content)) continue;
    for (const block of event.message.content) {
      if (block?.type === "tool_use") {
        if (typeof block.id !== "string" || asked.has(block.id)) return null;
        asked.set(block.id, FILE_TOOLS.includes(block.name) ? { tool: block.name, file: block.input?.file_path } : null);
      } else if (block?.type === "tool_result") {
        const use = asked.get(block.tool_use_id);
        if (use === undefined) return null;
        if (use === null) continue;
        asked.set(block.tool_use_id, null);
        if (typeof use.file !== "string" || use.file === "") { if (block.is_error === true) continue; return null; }
        const row = { tool: use.tool, path: placeOf(use.file, workDir), ok: block.is_error !== true };
        rows.set(JSON.stringify(row), row);
      }
    }
  }
  return [...asked.values()].some(Boolean) ? null : [...rows.values()];
}

/**
 * 글 파일 읽기 응답에 실제로 담긴 줄만 모은다. 요청한 범위나 성공 표시는 읽은 증거가 아니다.
 * 고친 뒤의 읽기는 edited로 표시한다. 고친 결과를 아직 모르면 고친 것으로 본다. 도구 기록을 믿을 수 없으면 null이다.
 */
function readTexts(events, workDir) {
  if (openedFiles(events, workDir) === null) return null;
  const asked = new Map(), edited = new Set(), rows = [];
  for (const event of events) {
    if (!["assistant", "user"].includes(event?.type) || !Array.isArray(event.message?.content)) continue;
    for (const block of event.message.content) {
      if (block?.type === "tool_use" && FILE_TOOLS.includes(block.name) && typeof block.input?.file_path === "string" && block.input.file_path !== "") {
        asked.set(block.id, { read: block.name === "Read", own: !event.parent_tool_use_id, path: placeOf(block.input.file_path, workDir), done: false });
      } else if (block?.type === "tool_result" && asked.has(block.tool_use_id)) {
        const use = asked.get(block.tool_use_id);
        use.done = true;
        if (block.is_error === true) continue;
        if (!use.read) { edited.add(use.path); continue; }
        if (!use.own) continue;
        const text = typeof block.content === "string" ? block.content : Array.isArray(block.content) ? block.content.filter(item => item?.type === "text" && typeof item.text === "string").map(item => item.text).join("\n") : "";
        const lines = text.split("\n").flatMap(line => { const match = line.replace(/\r$/, "").match(/^\s*(\d+)(?:\u2192|\t)(.*)$/); return match ? [[Number(match[1]), match[2]]] : []; });
        rows.push({ path: use.path, edited: edited.has(use.path) || [...asked.values()].some(item => !item.read && !item.done && item.path === use.path), lines });
      }
    }
  }
  return rows;
}

export function classify(run, { schema, workDir }) {
  const base = { output: null, servedModels: [], costUsd: null, ms: run.ms, denials: 0, readFiles: null, filesOpened: null, textReads: null, treeConfirmed: run.treeConfirmed };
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
    filesOpened: openedFiles(events, workDir),
    textReads: readTexts(events, workDir),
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
