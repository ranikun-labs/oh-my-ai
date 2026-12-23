#!/usr/bin/env node
// RPL-120 F4 E2E driver. A thin assembly of existing F4 engine functions (createF4AutoContinue,
// createContinuationLedger, createF4ScopePreservingCheckpoint, ownerApprovalDigest). It owns no scheduler,
// queue, or state store of its own. The engine enforces the Owner-approval gate (approval revision must equal
// the worktree HEAD read right before each runner call), so B after A stops with OWNER_APPROVAL_STALE when the
// approval was recorded against another HEAD.
//
// Default is a dry run: it prints the plan and the gate verdict for the first task, and calls no runner and
// writes no file. From the CLI, --execute needs the input's `execution` block and runs at most one task per call
// (RPL-168, lib/f4-execute-wiring.mjs); without that block it returns BLOCKED (EXECUTE_WIRING_REQUIRED) and nothing is
// run. `runF4E2e` with injected deps is the multi-step form that the fixtures use.
//
// Exit code (CLI only): 0 = PLANNED, TASK_FINISHED, EXECUTION_VERIFIED, GOAL_DONE or CONTINUED; 2 = everything else
// (BLOCKED, STOPPED including RELEASE_BLOCKER, REJECTED and any status this list does not know).
// 2 is the existing stop/CRITICAL_REPORT code of failure-ledger.mjs (STOP·CHECKPOINT) and of
// cross-runtime-codex-run.mjs (FAILED with STOP), and this driver already used 2 for BLOCKED, so no caller changes.
// 3 is reserved for the runner's pre-spawn refusal and is not used here. A stop must never exit 0 (RPL-534 false success).
//
// With `goalApproval` in the input (RPL-229), --execute runs the independent tasks of that goal one after another. The Host
// must verify the Owner (deps.verifyOwnerApproval). The CLI has no such Host, so it always stops there.
//
// Input JSON: { objective, approvals | goalApproval, requestedTaskIds?, stateRoot, runDir, execution? }.
//   objective: the approved scope in the RPL-120 approvedScope shape (objectiveId, scopeRevision, source,
//              requiredSources, items[{id, primaryJira?, owner?, dependsOn?}]). dependsOn (task ids) is
//              checked by the engine before every start, automatic or explicit; it is never stored in the
//              Checkpoint (RPL-168).
//   approvals: Owner-recorded approvals [{taskId, worktreePath, revision, scope}].
//   execution: see docs/contracts/f4-auto-continue.md, "--execute 1단계".
// --retry <taskId> (with --execute): run that one FAILED or BLOCKED task again. Nothing is retried without it.
// Evidence is written to <runDir>/f4-e2e-evidence.json and holds ids, states and codes only (no request
// bodies, prompts or tokens).
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createContinuationLedger, createF4AutoContinue } from "./lib/f4-auto-continue.mjs";
import { createF4ScopePreservingCheckpoint } from "./lib/f4-scope-preservation-checkpoint.mjs";
import { ownerApprovalDigest } from "./lib/cross-runtime-codex-runner.mjs";
import { checkpointScope, runF4ExecuteOnce, runF4GoalExecute } from "./lib/f4-execute-wiring.mjs";
import { renderCriticalReport } from "./lib/failure-ledger.mjs";

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const OBJECTIVE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;
const EVIDENCE_FILE = "f4-e2e-evidence.json";
const SHA40 = /^[0-9a-f]{40}$/i;

export function defaultReadWorktreeHead({ worktreePath }) {
  if (typeof worktreePath !== "string" || worktreePath.length === 0) throw new Error("WORKTREE_PATH_MISSING");
  const result = spawnSync("git", ["-C", worktreePath, "rev-parse", "--verify", "HEAD"], { encoding: "utf8" });
  if (result.status !== 0 || !SHA40.test(result.stdout.trim())) throw new Error("WORKTREE_HEAD_UNREADABLE");
  return result.stdout.trim();
}

function approvalsFor(list) {
  return new Map((Array.isArray(list) ? list : [])
    .filter(entry => entry && typeof entry.taskId === "string")
    .map(entry => [entry.taskId, entry]));
}

function validateObjective(objective) {
  if (!objective || typeof objective !== "object") return "OBJECTIVE_INVALID";
  if (typeof objective.objectiveId !== "string" || !OBJECTIVE_ID.test(objective.objectiveId)) return "OBJECTIVE_INVALID";
  if (typeof objective.scopeRevision !== "string" || objective.scopeRevision.trim() === "") return "OBJECTIVE_INVALID";
  if (!objective.source || typeof objective.source !== "object" || !Array.isArray(objective.requiredSources)) {
    return "OBJECTIVE_INVALID";
  }
  if (!Array.isArray(objective.items) || objective.items.length === 0) return "OBJECTIVE_INVALID";
  const ids = objective.items.map(item => item?.id);
  if (ids.some(id => typeof id !== "string" || !TASK_ID.test(id)) || new Set(ids).size !== ids.length) {
    return "OBJECTIVE_INVALID";
  }
  return null;
}

// Same verdict order as the engine's checkOwnerApproval (approval -> HEAD). Used for the dry-run report only;
// the engine re-checks everything before the runner.
async function gateFor(taskId, approval, readWorktreeHead) {
  if (!approval || typeof approval !== "object") return "REQUIRED";
  if (approval.taskId !== taskId) return "MISMATCH";
  let head;
  try { head = await readWorktreeHead({ worktreePath: approval.worktreePath }); } catch { return "REQUIRED"; }
  return head === approval.revision ? "OK" : "STALE";
}

// Dry run: validation, out-of-scope check and the first task's gate. Calls no runner, writes nothing.
export async function planF4E2e({ objective, approvals = [], requestedTaskIds = [],
  readWorktreeHead = defaultReadWorktreeHead }) {
  const invalid = validateObjective(objective);
  if (invalid) return { status: "STOPPED", code: invalid, runnerCalls: 0 };
  const ids = objective.items.map(item => item.id);
  const outside = requestedTaskIds.find(id => !ids.includes(id));
  if (outside !== undefined) return { status: "STOPPED", code: "OUT_OF_SCOPE", taskId: outside, runnerCalls: 0 };
  const recorded = approvalsFor(approvals);
  const firstGate = await gateFor(ids[0], recorded.get(ids[0]) ?? null, readWorktreeHead);
  return {
    status: "PLANNED",
    firstTaskGate: firstGate,
    steps: ids.map((taskId, index) => ({
      order: index + 1,
      taskId,
      approval: recorded.has(taskId) ? "RECORDED" : "MISSING",
      gate: index === 0 ? firstGate : "AFTER_PREDECESSOR",
    })),
    runnerCalls: 0,
  };
}

function pick(record, keys) {
  if (!record || typeof record !== "object") return null;
  return Object.fromEntries(keys.filter(key => record[key] !== undefined).map(key => [key, record[key]]));
}

function summarizeSteps(steps) {
  return steps.map(step => ({
    status: step.status,
    code: step.code ?? null,
    taskId: step.taskId ?? null,
    dispatched: step.dispatched ? pick(step.dispatched, ["status", "code", "taskId", "attemptId"]) : null,
  }));
}

// Execute: seed the Checkpoint if absent, dispatch the first task, feed its completion to the engine, which
// saves the Checkpoint and dispatches the next READY task only when the approval gate passes.
export async function runF4E2e({ objective, approvals = [], requestedTaskIds = [], stateRoot, runDir,
  execute = false, deps = {} }) {
  const readWorktreeHead = deps.readWorktreeHead ?? defaultReadWorktreeHead;
  const plan = await planF4E2e({ objective, approvals, requestedTaskIds, readWorktreeHead });
  if (!execute) return { ...plan, mode: "DRY_RUN" };
  if (plan.status !== "PLANNED") return { ...plan, mode: "EXECUTE" };
  const ids = objective.items.map(item => item.id);
  // RPL-534 사례 5: 출시 차단 표식이 있는 대상이 승인 범위에 있으면 dispatch 전에 멈춘다(runner 호출 0회).
  // 범위 전체를 먼저 보고, 체인 중간의 차단도 그 전에 잡아 일부만 실행되는 일을 막는다.
  // 출시 차단 조회는 배선 확인보다 먼저 한다. 배선이 없어도 차단이 기록돼 있으면 그 사실이 먼저 드러나야 한다.
  const releaseLedger = deps.failureLedger;
  const releaseLookup = typeof releaseLedger?.releaseBlocker === "function";
  if (releaseLookup) {
    for (const taskId of ids) {
      const blocked = await releaseLedger.releaseBlocker({ scope: taskId });
      if (blocked?.code === "RELEASE_BLOCKER") {
        return { mode: "EXECUTE", status: "STOPPED", code: "RELEASE_BLOCKER", taskId, runnerCalls: 0,
          immediateReport: renderCriticalReport(blocked, {}) };
      }
    }
  }
  const wired = typeof deps.checkpointStore?.readCheckpoint === "function"
    && typeof deps.checkpointStore?.compareAndSetCheckpoint === "function"
    && typeof deps.observeSource === "function" && typeof deps.runner === "function"
    && typeof stateRoot === "string" && stateRoot.length > 0 && typeof runDir === "string" && runDir.length > 0;
  // releaseBlockerCheck: CLEAR = 조회했고 차단 없음, NOT_RUN = 조회 장치가 주입되지 않아 확인하지 않음(CLI 경로).
  if (!wired) {
    return { status: "BLOCKED", code: "EXECUTE_WIRING_REQUIRED", mode: "EXECUTE", runnerCalls: 0,
      releaseBlockerCheck: releaseLookup ? "CLEAR" : "NOT_RUN" };
  }

  const { checkpointStore } = deps;
  const objectiveId = objective.objectiveId;
  const recorded = approvalsFor(approvals);
  const readOwnerApproval = deps.readOwnerApproval
    ?? (async ({ taskId }) => recorded.get(taskId) ?? null);
  const runnerCalls = [];
  let lastRunnerResult = null;
  const runner = async request => {
    runnerCalls.push({ taskId: request.taskId, attemptId: request.attemptId });
    lastRunnerResult = await deps.runner(request);
    return lastRunnerResult;
  };
  // RPL-534 (b): 장부 연결. deps.failureLedger는 record(엔진이 app-server FAILED에만 호출)와 check(다음 시도 전 판정)를 준다.
  // check는 실패 시도의 키와 현재 worktree HEAD(다음 시도의 tree 후보)로 SAME_CODE_TREE 등을 판정한다.
  const ledgerDep = deps.failureLedger;
  // RPL-534 사례 5: 게이트가 RELEASE_BLOCKER를 주면 그 판정을 기억해 결과 JSON의 immediateReport로 낸다.
  let releaseDecision = null;
  const failureGate = deps.failureGate ?? (typeof ledgerDep?.check === "function"
    ? async ({ taskId, invariantKey }) => {
      const decision = await ledgerDep.check({ scope: taskId, invariantKey,
        candidateHeadSha: await readWorktreeHead({ worktreePath: recorded.get(taskId)?.worktreePath }) });
      if (decision?.code === "RELEASE_BLOCKER") releaseDecision = decision;
      return decision;
    }
    : undefined);

  const stored = await checkpointStore.readCheckpoint({ objectiveId });
  if (stored?.ok !== true) return { status: "BLOCKED", code: "CHECKPOINT_UNAVAILABLE", mode: "EXECUTE", runnerCalls: 0 };
  if (stored.value === null) {
    const observed = await deps.observeSource({ taskId: ids[0] });
    const seed = createF4ScopePreservingCheckpoint({ approvedScope: checkpointScope(objective), currentCheckpoint: null,
      expectedCheckpointRevision: null, refresh: observed, recentExecution: null, nextReadyId: null, stopReason: null });
    if (!seed.ok) return { status: "STOPPED", code: "CHECKPOINT_SEED_REJECTED", mode: "EXECUTE", runnerCalls: 0 };
    const saved = await checkpointStore.compareAndSetCheckpoint({ objectiveId, expectedRevision: null,
      checkpoint: seed.checkpoint });
    if (saved?.ok !== true) return { status: "STOPPED", code: "CHECKPOINT_SEED_FAILED", mode: "EXECUTE", runnerCalls: 0 };
  }
  const current = await checkpointStore.readCheckpoint({ objectiveId });
  if (current?.ok !== true || !current.value) return { status: "BLOCKED", code: "CHECKPOINT_UNAVAILABLE", mode: "EXECUTE", runnerCalls: 0 };

  const ledger = createContinuationLedger(stateRoot);
  const engine = createF4AutoContinue({
    ledger,
    checkpointStore,
    approvedScope: objective,
    observeSource: deps.observeSource,
    buildRequest: deps.buildRequest ?? (({ taskId, attemptId, sourceRevision, checkpoint }) => {
      const approval = recorded.get(taskId) ?? null;
      return {
        taskId, attemptId, sourceRevision, checkpointRevision: checkpoint.checkpointRevision,
        writerLease: { taskId, attemptId, worktreePath: approval?.worktreePath ?? null,
          ownerApproval: approval ?? undefined, ownerApprovalRef: approval ? ownerApprovalDigest(approval) : null },
      };
    }),
    readOwnerApproval,
    readWorktreeHead,
    runner,
    ...(failureGate ? { failureGate } : {}),
    ...(typeof ledgerDep?.record === "function" ? { failureLedger: ledgerDep } : {}),
    newAttemptId: deps.newAttemptId ?? (() => randomUUID()),
    writer: deps.writer ?? "codex-writer",
  });

  const dispatched = await engine.dispatch(ids[0], current.value);
  let steps = [];
  if (dispatched.status === "DISPATCHED") {
    // 기본은 CLI Runner의 동기 완료다(장부 기록 대상 아님). completionSource가 "app-server"면 runner가 넘긴
    // completion(status·code)을 app-server 완료 이벤트로 엔진에 넘긴다. 실제 App Server 연결이 아니라 주입 지점이며,
    // 장부 기록 조건(app-server + FAILED)은 엔진이 판정한다.
    const completion = deps.completionSource === "app-server"
      ? { ...dispatched.completion, source: "app-server", eventId: `app-server:${dispatched.attemptId}`,
        status: lastRunnerResult?.completion?.status ?? null, code: lastRunnerResult?.completion?.code ?? null }
      : dispatched.completion;
    steps = (await engine.onCompletion(completion)).steps;
  }
  const last = steps.at(-1) ?? null;
  // A chained step whose own dispatch was refused is reported with that refusal, not as a plain CONTINUED.
  const refused = steps.find(step => step.dispatched && step.dispatched.status !== "DISPATCHED");
  const outcome = dispatched.status !== "DISPATCHED"
    ? { status: "STOPPED", code: dispatched.code ?? null }
    : refused
      ? { status: "STOPPED", code: refused.dispatched.code ?? null }
      : { status: last?.status ?? "NO_STEP", code: last?.code ?? null };

  const after = await checkpointStore.readCheckpoint({ objectiveId });
  const evidence = {
    schema: "f4-e2e-evidence/v1",
    objectiveId,
    outcome,
    dispatch: pick(dispatched, ["status", "code", "taskId", "attemptId"]),
    steps: summarizeSteps(steps),
    attempts: ids.map(taskId => ({ taskId, ...(pick(ledger.readAttempt(taskId),
      ["attemptId", "state", "code", "approvalRevision", "runnerStatus", "sourceRevision"]) ?? { state: null }) })),
    runnerCalls,
    checkpoint: after?.ok && after.value
      ? { checkpointRevision: after.value.checkpointRevision, nextReadyId: after.value.nextReadyId ?? null }
      : null,
  };
  fs.mkdirSync(runDir, { recursive: true });
  const evidencePath = path.join(runDir, EVIDENCE_FILE);
  fs.writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  return {
    mode: "EXECUTE", status: outcome.status, code: outcome.code, runnerCalls: runnerCalls.length,
    evidencePath, dispatch: dispatched,
    // RPL-534 사례 5: 출시 차단으로 멈춘 경우에만 채운다. 즉시 보고 본문(CRITICAL_REPORT)을 담는다.
    ledgerCode: releaseDecision ? "RELEASE_BLOCKER" : null,
    immediateReport: releaseDecision ? renderCriticalReport(releaseDecision, {}) : null,
    // Re-delivers a completion to the same engine (duplicate and resume checks). Not part of the JSON output.
    session: Object.freeze({ onCompletion: completion => engine.onCompletion(completion), inspect: engine.inspect }),
  };
}

function parseArgs(argv) {
  const out = { input: null, execute: false, retry: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--execute") out.execute = true;
    else if (argv[i] === "--input") { out.input = argv[i + 1] ?? null; i += 1; }
    else if (argv[i] === "--retry") { out.retry = argv[i + 1] ?? ""; i += 1; }
  }
  return out;
}

export async function main(argv, deps = {}) {
  const args = parseArgs(argv);
  if (!args.input) return { status: "BLOCKED", code: "INPUT_REQUIRED" };
  const readFile = () => JSON.parse(fs.readFileSync(args.input, "utf8"));
  let input;
  try { input = readFile(); } catch { return { status: "BLOCKED", code: "INPUT_INVALID" }; }
  const { objective, stateRoot, runDir, execution } = input;
  if (args.execute && execution !== undefined) {
    const plan = await planF4E2e({ objective, approvals: input.approvals, requestedTaskIds: input.requestedTaskIds ?? [] });
    if (plan.status !== "PLANNED") return { ...plan, mode: "EXECUTE" };
    // The file is read again on every use, so an approval the Owner removes meanwhile stops the start.
    const readInput = () => {
      const now = readFile();
      return { approvals: now.approvals, goalApproval: now.goalApproval, stateBinding: now.execution?.stateBinding };
    };
    const goalMode = input.goalApproval !== undefined;
    if (goalMode && (input.approvals !== undefined || args.retry !== null)) {
      return { mode: "EXECUTE", status: "BLOCKED", code: "GOAL_AND_TASK_APPROVAL_MIXED", runnerCalls: 0 };
    }
    return (goalMode ? runF4GoalExecute : runF4ExecuteOnce)({ objective, execution, readInput, stateRoot, runDir, inputPath: path.resolve(args.input),
      retryTaskId: args.retry, ...(deps.env ? { env: deps.env } : {}), deps });
  }
  return runF4E2e({ objective, approvals: input.approvals ?? [],
    requestedTaskIds: input.requestedTaskIds ?? [], stateRoot, runDir, execute: args.execute, deps });
}

const SUCCESS = new Set(["PLANNED", "TASK_FINISHED", "EXECUTION_VERIFIED", "GOAL_DONE", "CONTINUED"]);
export const exitCodeOf = result => SUCCESS.has(result.status) ? 0 : 2;

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = await main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  // 멈춤은 성공(0)으로 끝나지 않는다. 모르는 상태도 2다(RPL-534 거짓 성공 방지).
  process.exitCode = exitCodeOf(result);
}
