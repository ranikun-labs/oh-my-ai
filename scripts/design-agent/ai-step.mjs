// 범용 후보: 실행 환경에 묶이지 않은 AI 호출 계약, 예산 확인, 형식 오류 1회 재시도. 디자인 지식 없음.
// 요청: {step, prompt, workDir, allowedTools, schema?, maxUsd, reserveUsd?(다음 단계 몫), timeoutMs, maxOutputTokens?, model, effort}
// 응답: {status, reason, output, requestedModel, servedModels, costUsd|null, ms, denials, readFiles|null, filesOpened|null, textReads|null}
// readFiles: AI가 실제로 끝까지 열어 본 작업 폴더 안 이미지의 상대 이름. 도구 기록을 읽지 못했으면 null이다.
// filesOpened: 파일 도구가 연 [{tool, path, ok}]. path는 작업 폴더 안 상대 경로이거나 "작업 폴더 밖"이다. 기록이 불완전하면 null이고, 성공·실패 판정에는 쓰지 않는다.
// textReads: 글 파일 읽기 응답이 실제로 돌려준 줄 [{path, edited, lines: [[줄 번호, 글]]}]. edited는 AI가 그 파일을 고친 뒤의 읽기다. 글이 들어 있어 호출 기록에는 남기지 않는다.
import path from "node:path";

export const AI_STATUSES = ["OK", "FORMAT_ERROR", "UNKNOWN", "DENIED", "BUDGET", "FAILED"];

/** AI 결과물이 약속한 형식이 아닐 때만 던진다. 이 오류만 새 폴더에서 1회 다시 시도한다. */
export class FormatError extends Error {}
/** 답은 왔지만 그 답을 믿을 근거를 확인할 수 없을 때 던진다. 다시 부르지 않는다. */
export class UnverifiedError extends Error {}

export function createBudget({ totalUsd, totalMs, now = Date.now }) {
  const startedAt = now();
  let spent = 0;
  return {
    get spentUsd() { return spent; },
    remainingUsd: () => totalUsd - spent,
    remainingMs: () => totalMs - (now() - startedAt),
    /** 비용을 모르면 그 호출의 상한 전액을 쓴 것으로 센다. */
    charge(costUsd, capUsd) { spent += costUsd === null ? capUsd : costUsd; },
  };
}

/** 호출 상한은 끝난 뒤에 멈추므로 실측으로 1%쯤 넘는다. 총액을 지키려고 상한보다 이만큼 더 남아 있어야 부른다. */
const OVERRUN = 1.02;
/** 이 상한들로 차례로 부를 때 남아 있어야 하는 돈. 뒤에 꼭 필요한 호출의 몫을 앞 호출이 쓰지 못하게 할 때도 쓴다. */
export const budgetFor = (...caps) => caps.reduce((sum, cap) => sum + cap, 0) * OVERRUN;

const finiteCost = value => typeof value === "number" && Number.isFinite(value) && value >= 0;

const openedRecord = rows => (Array.isArray(rows) && rows.every(row => typeof row?.tool === "string" && typeof row.path === "string" && !path.isAbsolute(row.path) && !row.path.split("/").includes("..") && typeof row.ok === "boolean")
  ? rows.map(row => ({ tool: row.tool, path: row.path, ok: row.ok })) : null);

/** 예산을 확인하고 한 번만 부른다. 부르지 못했으면 called=false다. problem은 넣어 줄 파일이 온전하지 않은 이유이고, 있으면 부르지 않는다. */
export async function callOnce({ adapter, budget, request, problem = null, onRecord = () => {} }) {
  const entry = {
    step: request.step, attempt: request.attempt ?? 1, runtime: adapter.id, requested_model: request.model, effort: request.effort ?? null,
    served_models: [], cap_usd: request.maxUsd, cost_usd: null, overrun_usd: 0, ms: 0, denials: 0, read_files: null, files_opened: null, status: "NOT_RUN", reason: null,
  };
  const refuse = (reason, status = "BUDGET") => {
    onRecord(Object.assign(entry, { reason }));
    return { called: false, status, reason };
  };
  if (problem) return refuse(problem, "INPUT");
  if (budget.remainingUsd() < budgetFor(request.maxUsd)) return refuse("budget_insufficient");
  if (budget.remainingUsd() < budgetFor(request.maxUsd, request.reserveUsd ?? 0)) return refuse("budget_reserved_for_next_step");
  const remainingMs = budget.remainingMs();
  if (remainingMs <= 0) return refuse("time_exhausted");
  entry.status = "RUNNING"; // 도중에 죽어도 호출한 사실이 남는다.
  onRecord(entry);
  let result;
  try {
    result = await adapter.run({ ...request, timeoutMs: Math.min(request.timeoutMs, remainingMs) });
  } catch (error) {
    result = { status: "UNKNOWN", reason: `adapter_error:${error.code || error.name}` };
  }
  let { status } = result;
  let reason = result.reason ?? null;
  if (!AI_STATUSES.includes(status)) { status = "UNKNOWN"; reason = "adapter_status_invalid"; }
  const denials = Number.isSafeInteger(result.denials) ? result.denials : 0;
  if (status === "OK" && denials > 0) { status = "DENIED"; reason = "permission_denied"; }
  const costUsd = finiteCost(result.costUsd) ? result.costUsd : null;
  budget.charge(costUsd, request.maxUsd);
  Object.assign(entry, {
    status, reason, denials, cost_usd: costUsd, ms: result.ms ?? 0, served_models: result.servedModels ?? [],
    read_files: Array.isArray(result.readFiles) ? result.readFiles : null, files_opened: openedRecord(result.filesOpened),
    overrun_usd: costUsd === null ? 0 : Math.max(0, costUsd - request.maxUsd),
  });
  onRecord(entry);
  return { called: true, ...result, status, reason, costUsd, denials };
}

/**
 * 형식 오류만 새 작업 폴더에서 1회 다시 부른다.
 * prepare()는 새 workDir을 만들고, accept(result, workDir, attempt)는 결과를 검사해 값을 돌려주거나 FormatError를 던진다.
 * inspect(workDir)는 부르기 직전에 넣어 줄 파일을 확인해 문제의 이유나 null을 돌려준다. 문제가 있으면 그 시도는 부르지 않고 INPUT으로 끝난다.
 * observe(result, workDir, attempt)는 실제로 부른 시도마다, 실패했어도 한 번 불린다.
 */
export async function callWithFormatRetry({ adapter, budget, request, prepare, accept, inspect = () => null, observe = () => {}, onRecord = () => {} }) {
  let last;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const workDir = prepare(attempt);
    let entry = null;
    last = await callOnce({ adapter, budget, request: { ...request, workDir, attempt }, problem: inspect(workDir), onRecord: value => { entry = value; onRecord(value); } });
    if (last.called) observe(last, workDir, attempt);
    if (last.status === "OK") {
      try {
        return { status: "OK", value: accept(last, workDir, attempt), attempt };
      } catch (error) {
        const status = error instanceof FormatError ? "FORMAT_ERROR" : error instanceof UnverifiedError ? "UNKNOWN" : "FAILED";
        last = { ...last, status, reason: error.message };
        onRecord(Object.assign(entry, { status: last.status, reason: last.reason }));
      }
    }
    if (last.status !== "FORMAT_ERROR") break;
  }
  return { status: last.status, reason: last.reason, value: null };
}
