// 레포 밖 시험 드라이버 (커밋 금지). PHASE=1: A 실행 + App Server 알림 → B 승인 게이트 관측.
// PHASE=2: approval-B.json(A 후 HEAD) 기록 뒤 B dispatch → cli completion → GOAL_DONE, 늦은 이벤트 확인.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
const R = "/home/user/oh-my-ai/scripts/lib";
const { createContinuationLedger, createF4AutoContinue } = await import(`${R}/f4-auto-continue.mjs`);
const { createAppServerCompletionAdapter } = await import(`${R}/f4-app-server-completion.mjs`);
const { runCodexRequest, ownerApprovalDigest } = await import(`${R}/cross-runtime-codex-runner.mjs`);
const { createF4ScopePreservingCheckpoint } = await import(`${R}/f4-scope-preservation-checkpoint.mjs`);
const B = process.env.B, WT = `${B}/wt`, EV = `${B}/ev`, PHASE = process.env.PHASE;
const stateRoot = `${process.env.XDG_STATE_HOME}/oh-my-ai`;
const git = (...a) => execFileSync("git", ["-C", WT, ...a], { encoding: "utf8" }).trim();
const jr = f => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const jw = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));
const SRC = "https://jira.example.invalid/rest/api/3/search"; // 라벨만 Jira. 실제 reader는 worktree git   // 더미 reader: Jira가 아니라 worktree git 커밋으로 DONE 판정
const approvedScope = { objectiveId: "RPL-168", scopeRevision: "RPL-168/f4-cloud-run-r1",
  source: { uri: "https://jira.example.invalid/browse/RPL-168", revision: "RPL-168/f4-cloud-run-r1", coverage: "COMPLETE" },
  requiredSources: [{ uri: SRC }],
  items: [{ id: "A", primaryJira: "A", owner: "A" }, { id: "B", primaryJira: "B", owner: "B" }] };
const committed = file => { try { execFileSync("git", ["-C", WT, "cat-file", "-e", `HEAD:${file}`], { stdio: "ignore" }); return true; } catch { return false; } };
const observations = () => [
  { id: "A", status: committed("f4-sandbox/A.txt") ? "DONE" : "READY" },
  { id: "B", status: committed("f4-sandbox/B.txt") ? "DONE" : (committed("f4-sandbox/A.txt") ? "READY" : "WAITING") }];
const cpFile = `${EV}/checkpoint.json`;
const store = {
  async readCheckpoint() { return { ok: true, value: jr(cpFile) }; },
  async compareAndSetCheckpoint({ expectedRevision, checkpoint }) {
    if ((jr(cpFile)?.checkpointRevision ?? null) !== expectedRevision) return { ok: false };
    jw(cpFile, checkpoint); fs.appendFileSync(`${EV}/checkpoint-revisions.txt`, `${checkpoint.checkpointRevision}\n`);
    return { ok: true };
  } };
const observeSource = async () => {
  const prior = jr(cpFile)?.sourceCoverage?.find(r => r.uri === SRC)?.revision ?? null;
  return { sourceUri: SRC, sourceRevision: `git-head/${git("rev-parse", "HEAD")}`, expectedPriorRevision: prior,
    refreshScope: "FULL_SOURCE", coverage: "COMPLETE", partialReasons: [], observations: observations() };
};
const approvalOf = taskId => jr(`${EV}/approval-${taskId}.json`);
const runnerLog = `${EV}/runner-calls.jsonl`;
const runner = async request => {
  const t0 = Date.now();
  const res = await runCodexRequest(request);
  const slim = { taskId: request.writerLease.taskId, status: res.status, code: res.code ?? null, threadId: res.threadId,
    turnId: res.turnId, effective: res.effective, usage: res.usage, writer: res.writer, finalMessage: res.finalMessage,
    outOfScope: res.outOfScope, ms: Date.now() - t0 };
  fs.appendFileSync(runnerLog, JSON.stringify(slim) + "\n");
  return res;
};
const engine = createF4AutoContinue({ ledger: createContinuationLedger(stateRoot), checkpointStore: store, approvedScope,
  observeSource,
  buildRequest: ({ taskId, attemptId }) => { const a = approvalOf(taskId); return {
    configuredExecutablePath: process.env.CODEX_BIN, model: process.env.MODEL, effort: process.env.EFFORT, mode: "NEW", cwd: WT, worktreeRoots: [WT],
    timeoutMs: 600000, usageCeilingPercent: 80, ownerUsageException: process.env.OWNER_USAGE_EXCEPTION === "1", promptText: fs.readFileSync(`${EV}/prompt-${taskId}.txt`, "utf8"),
    writerLease: { taskId, attemptId, worktreePath: WT, ownerApproval: a, ownerApprovalRef: a ? ownerApprovalDigest(a) : "none" } }; },
  readOwnerApproval: async ({ taskId }) => approvalOf(taskId),
  readWorktreeHead: async () => git("rev-parse", "HEAD"),
  runner, newAttemptId: () => randomUUID(), writer: "codex-writer" });
const threads = jr(`${EV}/threads.json`) ?? {};
const adapter = createAppServerCompletionAdapter({ autoContinue: engine,
  lookupAttempt: async ({ threadId }) => threads[threadId] ?? null });
const calls = () => fs.existsSync(runnerLog) ? fs.readFileSync(runnerLog, "utf8").trim().split("\n").length : 0;
// App Server 알림: 캡처한 실제 형태에 A/B 실제 exec 결과(threadId, turnId)를 넣어 조립한다 (합성 이벤트).
const turnCompleted = (r, status) => ({ method: "turn/completed", params: { threadId: r.threadId,
  turn: { id: r.turnId, rootTurnId: r.turnId, items: [], itemsView: "summary", status, error: null,
    startedAt: null, completedAt: null, durationMs: r.ms } }, emittedAtMs: Date.now() });
const out = jr(`${EV}/driver-out.json`) ?? {};

if (PHASE === "1") {
  const seed = createF4ScopePreservingCheckpoint({ approvedScope, currentCheckpoint: null, expectedCheckpointRevision: null,
    refresh: await observeSource(), recentExecution: null, nextReadyId: null, stopReason: null });
  if (!seed.ok) throw new Error("seed " + JSON.stringify(seed));
  jw(cpFile, seed.checkpoint); fs.writeFileSync(`${EV}/checkpoint-revisions.txt`, `${seed.checkpoint.checkpointRevision}\n`);
  out.REV_0 = seed.checkpoint.checkpointRevision;
  out.S5 = await engine.dispatch("A", seed.checkpoint);           // cli completion은 넘기지 않는다
  out.S5_calls = calls();
  out.attemptA_afterDispatch = jr(`${stateRoot}/f4-continue/attempt-A.json`);
  const rA = fs.readFileSync(runnerLog, "utf8").trim().split("\n").map(JSON.parse).at(-1);
  if (out.S5.status !== "DISPATCHED" || rA.status !== "SUCCEEDED") { jw(`${EV}/driver-out.json`, out); console.log(JSON.stringify(out, null, 1)); process.exit(10); }
  threads[rA.threadId] = { taskId: "A", attemptId: out.S5.attemptId, sourceRevision: out.S5.sourceRevision };
  jw(`${EV}/threads.json`, threads);
  out.notifA = turnCompleted(rA, "completed"); jw(`${EV}/notif-A.json`, out.notifA);
  out.S6 = await adapter.handleNotification(out.notifA);
  out.S6_calls = calls();
  out.S7_dup = await adapter.handleNotification(out.notifA);
  out.S7b_cli = out.S5.completion ? await engine.onCompletion(out.S5.completion) : "no-cli-completion";
  out.P1_calls = calls();
} else if (PHASE === "RB") {
  const c = jr(`${EV}/driver-out.json`).P2_dispatchB.completion;   // 멈춘 B의 cli completion
  out.RB_resume = await engine.resume(c);
  out.RB_calls = calls();
} else if (PHASE === "R") {
  // App Server 이벤트로 A는 COMPLETED, 이벤트는 RECEIVED에서 멈춤 → Main 커밋 후 resume으로 이어 간다.
  const n = jr(`${EV}/notif-A.json`), t = threads[n.params.threadId];
  const ev = { source: "app-server", eventId: `${n.params.threadId}:${n.params.turn.id}`, taskId: t.taskId,
    attemptId: t.attemptId, sourceRevision: t.sourceRevision, status: "SUCCEEDED", prHead: null };
  out.R_resume = await engine.resume(ev);
  out.R_calls = calls();
} else {
  const cp = jr(cpFile);
  out.P2_dispatchB = await engine.dispatch("B", cp);
  out.P2_calls = calls();
  if (out.P2_dispatchB.completion) out.P2_cliB = await engine.onCompletion(out.P2_dispatchB.completion);
  const rB = fs.readFileSync(runnerLog, "utf8").trim().split("\n").map(JSON.parse).at(-1);
  if (rB.taskId === "B" && rB.threadId) {
    threads[rB.threadId] = { taskId: "B", attemptId: out.P2_dispatchB.attemptId, sourceRevision: out.P2_dispatchB.sourceRevision };
    jw(`${EV}/threads.json`, threads);
    out.S7_lateB = await adapter.handleNotification(turnCompleted(rB, "completed"));
  }
  out.P2_finalCalls = calls();
}
out.attemptA = jr(`${stateRoot}/f4-continue/attempt-A.json`);
out.attemptB = jr(`${stateRoot}/f4-continue/attempt-B.json`);
jw(`${EV}/driver-out.json`, out);
console.log(JSON.stringify(out, (k, v) => k === "checkpoint" ? "[checkpoint]" : v, 1));
