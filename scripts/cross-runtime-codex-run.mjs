#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { runCodexRequest, releaseWriterLock } from "./lib/cross-runtime-codex-runner.mjs";
import { checkReleaseBlocker, evaluateScopeFailures, recordFailure, resolveLedgerAnchor } from "./lib/failure-ledger.mjs";
import { readInstalledCapabilities } from "./lib/model-policy.mjs";

const BLOCKED_BOUNDARY = { claim_status: "NOT_ACQUIRED", dispatch_status: "NOT_RUN" };
const STOP_DECISIONS = new Set(["STOP", "CHECKPOINT"]);

// RPL-542: one ledger anchor for both the record path and the gate path. The anchor is the repository's main
// worktree (see resolveLedgerAnchor), so a worktree, Resume, or session change cannot split the count.
// Every call also reads the current worktree's own file, which older builds wrote, and decides on the merged events.
function createCliFailureLedger(lease, options) {
  const worktreePath = lease.worktreePath;
  const anchor = resolveLedgerAnchor(worktreePath);
  const ledgerOptions = {
    stateRootOverride: options.stateRootOverride,
    env: options.env,
    legacyCwd: worktreePath,
  };
  const scope = lease.taskId;
  // The last STOP or CHECKPOINT the gate returned. The in-runner gate call reports through this (see main).
  let lastBlock = null;
  // Returns the first STOP or CHECKPOINT decision, or null when the Writer run may start. Throws on any read error.
  const gate = () => {
    // One decision over both files: judging them separately would count one failure in each as two first failures
    // and let the Writer run once more (RPL-534).
    const decision = evaluateScopeFailures(anchor, { scope }, ledgerOptions);
    if (decision.status === "ALLOW") return null;
    lastBlock = decision;
    return decision;
  };
  // RPL-534 사례 6: scope에 출시 차단 표식이 남았는지. 읽기 오류는 null이 아니라 "UNREADABLE"로 돌려 재개 안내를 막는다.
  const releaseBlocker = () => {
    try {
      const decision = checkReleaseBlocker(anchor, { scope }, ledgerOptions);
      if (decision.code === "RELEASE_BLOCKER") return decision;
      return null;
    } catch {
      return "UNREADABLE";
    }
  };
  return {
    gate,
    releaseBlocker,
    lastBlockCode: () => lastBlock?.code ?? null,
    deps: {
      failureLedger: { record: input => recordFailure(anchor, input, ledgerOptions) },
      // RPL-542 M-01: the runner calls this again while it holds the Writer lock, right before spawn.
      failureGate: gate,
    },
  };
}

// STOP and CHECKPOINT differ in what happens next (the same CLI exit code 3 for both):
// STOP: approach-change with a new strategy reopens the task (Owner records it). CHECKPOINT: approach-change cannot
// clear it; an independent design review is needed first. Neither path is run by an AI.
const NEXT_ACTION = {
  STOP: "Owner: 새 전략을 approach-change로 기록하면 이 작업의 Writer 실행이 다시 허용된다. AI는 실행하지 않는다.",
  CHECKPOINT: "독립 설계 재검토 필요: approach-change로 해제할 수 없다. AI는 재시도하지 않는다.",
};
// RPL-534 사례 6: 출시 차단은 approach-change로 풀리지 않는다. 일반 STOP 문구를 쓰면 잘못 안내하므로 따로 둔다.
const RELEASE_BLOCKER_NEXT_ACTION = "출시 차단: Owner 결정 전까지 Writer 실행 금지. AI는 재시도하지 않는다.";

function nextActionOf(status, code) {
  if (code === "RELEASE_BLOCKER") return RELEASE_BLOCKER_NEXT_ACTION;
  return NEXT_ACTION[status];
}

// RPL-534 사례 6: a Writer run stopped by its time limit is recorded as "시간 초과" and needs a checkpoint, not a retry.
const TIMEOUT_NEXT_ACTION = "시간 초과: 자동 재시도 금지. 독립 설계 재검토 후 Checkpoint로 재개 여부를 정한다. AI는 재시도하지 않는다.";

// RPL-168: run() was called but the CLI cannot say whether the Writer child started (no result, or the error came first).
const UNKNOWN_START_NEXT_ACTION = "시작 여부를 확인할 수 없다. 자동 재시도 금지. Owner 또는 독립 검토 후 Checkpoint로 정한다. AI는 재시도하지 않는다.";
// RPL-168: run() returned a result, and only the CLI's post-processing failed. priorStatus shows what the run reported.
const POST_RUN_NEXT_ACTION = "실행 결과는 받았으나 후처리에 실패했다. priorStatus와 failureLedger를 확인한다. 자동 재시도 금지. AI는 재시도하지 않는다.";

function timeoutReport(scope, result) {
  return { kind: "CRITICAL_REPORT", scope, invariantKey: result.ledgerKey ?? null, decision: "CHECKPOINT_REQUIRED",
    occurrences: result.failureLedger?.occurrences ?? null,
    nextStep: `${TIMEOUT_NEXT_ACTION} (CRITICAL_REPORT는 승인 요청이 아니다.)` };
}

const RUN_USAGE = "Usage: node scripts/cross-runtime-codex-run.mjs --request <json> --prompt <txt> --role <role>";
const RUN_FLAGS = new Set(["--request", "--prompt", "--role"]);

// RPL-542: the three run flags, each exactly once with a value. Any other flag (for example --runtime-capabilities)
// is refused, so a file argument can never replace the installed capabilities. Returns null on any usage error.
function parseRunArgs(args) {
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!RUN_FLAGS.has(flag) || values[flag] !== undefined) return null;
    if (typeof value !== "string" || value === "" || value.startsWith("--")) return null;
    values[flag] = value;
  }
  if (![...RUN_FLAGS].every(flag => values[flag] !== undefined)) return null;
  return values;
}

function blockedBeforeSpawn(code, decision) {
  return { status: "BLOCKED", code, ...(decision ? { scope: decision.scope, invariantKey: decision.invariant_key,
    decision: decision.status, occurrences: decision.occurrences, nextAction: nextActionOf(decision.status, decision.code) } : {}),
    attemptBoundary: BLOCKED_BOUNDARY };
}

// blocker: the scope's release-blocker decision, null when none, or "UNREADABLE" when the ledger could not be read.
// RPL-534 사례 6(요구 4): 범위에 출시 차단이 있으면 재개 안내 대신 출시 차단 안내를 낸다. 읽기 실패도 재개 안내를 내지 않는다.
function criticalReport(scope, result, blocker) {
  if (blocker === "UNREADABLE") {
    return { kind: "CRITICAL_REPORT", scope, invariantKey: result.ledgerKey ?? null, decision: "UNKNOWN",
      occurrences: null, releaseBlocker: "UNKNOWN",
      nextStep: "장부를 읽지 못해 출시 차단 여부를 확인할 수 없다. Owner 확인 전까지 재시도 금지. AI는 재시도하지 않는다. (CRITICAL_REPORT는 승인 요청이 아니다.)" };
  }
  if (blocker) {
    return { kind: "CRITICAL_REPORT", scope, invariantKey: blocker.invariant_key ?? null, decision: blocker.status,
      occurrences: blocker.occurrences ?? null, releaseBlocker: true,
      nextStep: `${RELEASE_BLOCKER_NEXT_ACTION} (CRITICAL_REPORT는 승인 요청이 아니다.)` };
  }
  return { kind: "CRITICAL_REPORT", scope, invariantKey: result.ledgerKey ?? null,
    decision: result.failureLedger.status, occurrences: result.failureLedger.occurrences ?? null,
    // Same follow-up text as the pre-spawn block (STOP vs CHECKPOINT). The report is an Owner input, not an approval request.
    nextStep: `${nextActionOf(result.failureLedger.status, result.failureLedger.code)} (CRITICAL_REPORT는 승인 요청이 아니다.)` };
}

export async function main(args, run = runCodexRequest, read = readFileSync, options = {}) {
  // Operator-only: clear a Writer lock after confirming no recorded process is alive. See releaseWriterLock.
  if (args[0] === "--release-writer-lock") {
    if (args.length !== 6 || args[2] !== "--by" || args[4] !== "--reason") {
      return { exitCode: 2, error: "Usage: node scripts/cross-runtime-codex-run.mjs --release-writer-lock <taskId> --by <who> --reason <text>" };
    }
    const result = releaseWriterLock(args[1], { by: args[3], reason: args[5] });
    return { exitCode: result.status === "RELEASED" ? 0 : 3, result };
  }
  const parsed = parseRunArgs(args);
  if (!parsed) return { exitCode: 2, error: RUN_USAGE };
  let request;
  try {
    request = JSON.parse(read(parsed["--request"], "utf8"));
    request.promptText = read(parsed["--prompt"], "utf8");
  } catch {
    return { exitCode: 3, result: { status: "BLOCKED", code: "REQUEST_INVALID",
      attemptBoundary: { claim_status: "NOT_ACQUIRED", dispatch_status: "NOT_RUN" } } };
  }
  // RPL-542: the requested role is only the policy input (modelPolicyRole). It grants no sandbox or lease rights;
  // Writer Lease and owner approval checks stay in the runner.
  // Installed capabilities: absent stays undefined (the runner fails closed with RUNTIME_UNSUPPORTED); invalid is refused here.
  const installed = readInstalledCapabilities(options.env);
  if (installed.state === "invalid") {
    return { exitCode: 3, result: { status: "BLOCKED", code: "RUNTIME_CAPABILITIES_INVALID", reasons: installed.errors,
      attemptBoundary: BLOCKED_BOUNDARY } };
  }
  const cliDeps = { modelPolicyRole: parsed["--role"], runtimeCapabilities: installed.value };
  let ledger = null;
  if (request.writerLease !== undefined) {
    // Gate before any spawn. A ledger read error or an unresolvable anchor is BLOCKED, never PASS (fail closed).
    try {
      ledger = createCliFailureLedger(request.writerLease, options);
    } catch {
      return { exitCode: 3, result: blockedBeforeSpawn("FAILURE_LEDGER_UNAVAILABLE") };
    }
    let decision;
    try {
      decision = ledger.gate();
    } catch {
      return { exitCode: 3, result: blockedBeforeSpawn("FAILURE_LEDGER_UNAVAILABLE") };
    }
    if (decision) {
      return { exitCode: 3, result: blockedBeforeSpawn(`FAILURE_LEDGER_${decision.status}`, decision) };
    }
  }
  // RPL-168: once run() is called, the Writer child may already have started. An error from that point is never
  // reported as NOT_RUN/BLOCKED (that would let the caller run the task again). It is INDETERMINATE with no retry.
  let result;
  try {
    result = await run(request, { ...cliDeps, ...(ledger?.deps ?? {}) });
  } catch {
    return { exitCode: 4, result: indeterminateAfterCall({ code: "RUN_OUTCOME_UNKNOWN" }) };
  }
  try {
    // A gate block that the runner found under the Writer lock gets the same follow-up text as the pre-spawn block.
    if (result.status === "BLOCKED" && result.code === "FAILURE_LEDGER_STOP") {
      result.nextAction = nextActionOf("STOP", ledger?.lastBlockCode() ?? null);
    }
    if (result.status === "BLOCKED" && result.code === "FAILURE_LEDGER_CHECKPOINT") {
      result.nextAction = NEXT_ACTION.CHECKPOINT;
    }
    let exitCode = { SUCCEEDED: 0, BLOCKED: 3, INDETERMINATE: 4, FAILED: 5 }[result.status] ?? 4;
    // A FAILED run whose recorded decision is STOP or CHECKPOINT is the CRITICAL_REPORT input for the Owner (exit 2).
    if (result.status === "FAILED" && STOP_DECISIONS.has(result.failureLedger?.status)) {
      exitCode = 2;
      result.criticalReport = criticalReport(request.writerLease.taskId, result, ledger?.releaseBlocker() ?? null);
    }
    // RPL-534 사례 6: a Writer run killed by its time limit exits 2 with CHECKPOINT_REQUIRED. The runner already
    // recorded it as "시간 초과" under the Writer lock (recordWriterFailure), so a failed record never reaches here.
    if (result.status === "INDETERMINATE" && result.code === "TIMEOUT" && request.writerLease !== undefined) {
      exitCode = 2;
      result.nextAction = TIMEOUT_NEXT_ACTION;
      result.criticalReport = timeoutReport(request.writerLease.taskId, result);
    }
    return { exitCode, result };
  } catch {
    // The run already returned, so keep what it reports (writer, threadId, ledger key) and mark it not retryable.
    // Only plain fields are copied: reading other fields of a half-broken result could throw again.
    return { exitCode: 4, result: indeterminateAfterCall({ code: "POST_RUN_ERROR", result,
      nextAction: POST_RUN_NEXT_ACTION }) };
  }
}

// RPL-168: the CLI's INDETERMINATE result after run() was called. Claim and dispatch are UNKNOWN because the CLI
// cannot prove whether the child started, so the attempt boundary blocks any retry (fail closed).
// Only plain fields are copied from a run result, one by one, so a half-broken value cannot throw here again.
function indeterminateAfterCall({ code, result, nextAction = UNKNOWN_START_NEXT_ACTION }) {
  const keep = (name) => { try { return result?.[name] ?? null; } catch { return null; } };
  const ledger = (() => { try { const f = result?.failureLedger; return f ? { status: f.status ?? null,
    code: f.code ?? null, occurrences: f.occurrences ?? null } : null; } catch { return null; } })();
  return { status: "INDETERMINATE", code, retryAllowed: false,
    priorStatus: keep("status"), priorCode: keep("code"),
    threadId: keep("threadId"), writer: keep("writer"), ledgerKey: keep("ledgerKey"),
    // The failure ledger decision (for example STOP) is kept, so the Owner still sees why the task must not run again.
    failureLedger: ledger,
    attemptBoundary: { claim_status: "UNKNOWN", dispatch_status: "UNKNOWN" },
    nextAction };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const response = await main(process.argv.slice(2));
  if (response.error) console.error(response.error);
  else console.log(JSON.stringify(response.result));
  process.exitCode = response.exitCode;
}
