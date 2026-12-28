#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { handleClaudeCheckpointHook } from "./lib/context-checkpoint-claude.mjs";
import { handleCodexCheckpointHook } from "./lib/context-checkpoint-codex.mjs";
import { evaluatePromptPreflightHook } from "./prompt-preflight-hook.mjs";
import {
  checkpointHandoffPreflight,
  checkpointStatus,
  resolveCheckpoint,
  verifyCheckpointSource,
  verifyRecordedCheckpointSource,
  withSourceEvidence,
} from "./lib/context-checkpoint-state.mjs";
import { rememberWorkStartExecution } from "./lib/work-start-execution-state.mjs";
import { evaluateKoreanReportGuard } from "./lib/korean-report-guard.mjs";
import { evaluateOwnerHandoffAdvisory } from "./lib/owner-handoff-stop-advisory.mjs";
import { bareReferenceNextTurnNotice, evaluateBareReferenceAdvisory } from "./lib/bare-reference-stop-advisory.mjs";
import { appendHookFailure } from "./lib/hook-failure-state.mjs";
import { evaluateJiraCreateGuard } from "./lib/jira-create-field-guard.mjs";
import { handleJiraTicketRuntimeInput } from "./lib/jira-ticket-runtime-entry.mjs";
import { formatWorkStateObservationView } from "./lib/work-state-observation-view.mjs";
import { formatWorkTree } from "./lib/work-tree-view.mjs";
import { jiraObservations } from "./lib/jira-observations.mjs";
import { FACADE_COMMANDS, runFacade } from "./lib/oh-my-ai-facade.mjs";
import { runUsageCommand } from "./lib/claude-session-usage.mjs";
import { runDevaiStatus } from "./lib/devai-status.mjs";
import { buildPreloadBlock, loadContextConfig } from "./lib/oh-my-ai-context.mjs";
import { evaluateApprovalLevelGuard } from "./lib/approval-level-guard.mjs";
import { GUARD_RECOVERY_HINT, guardFailureDecision, isCommandParseFailure } from "./lib/guard-failure-deny.mjs";
import { evaluateMergeBoundaryGuard, mergeTargets } from "./lib/merge-boundary-guard.mjs";
import { ownerConfirmPostToolUse } from "./lib/merge-boundary-owner-confirm-audit.mjs";
import { budgetTimeout, enableHookBudget } from "./lib/merge-boundary.mjs";
import { evaluatePushGuard } from "./lib/push-guard.mjs";
import { ciWatchNotice } from "./lib/ci-watch-notice.mjs";
import { clearOwnerDecisions, decisionQueuePostToolUse, formatDecisionNotice, pendingOwnerDecisions } from "./lib/owner-decision-queue.mjs";
import { JIRA_GUARD_FAILURE_ERROR_CODE, jiraPostToolUseFields, jiraPreToolUsePayload, limitJudgingBy } from "./lib/jira-tracking-guard.mjs";
import { evaluateAgentModelGuard } from "./lib/agent-model-guard.mjs";
import { evaluateReadonlyAgentBashGuard } from "./lib/readonly-agent-bash-guard.mjs";

const CONFIG_FALLBACK_MESSAGE = "[oh-my-ai] config.json을 읽지 못해 기본값(context.inject=on, preload 없음)으로 동작합니다. `ohmyai config list`로 확인하세요.";
import { coreSkillNotice } from "./lib/core-skill-exposure.mjs";
import { runSessionStartAutoUpdate } from "./lib/session-start-auto-update.mjs";
import { startSessionModelPolicyInstall } from "./lib/session-start-model-policy.mjs";

const args = process.argv.slice(2);
const command = args[0];

if (command === "hook") {
  runHook(args.slice(1));
} else if (command === "context-checkpoint") {
  runContextCheckpoint(args.slice(1));
} else if (command === "work-start") {
  runWorkStart(args.slice(1));
} else if (command === "jira-ticket") {
  runJiraTicket(args.slice(1));
} else if (command === "work-view") {
  runWorkView(args.slice(1));
} else if (command === "usage") {
  // process.exit 를 쓰면 파이프 stdout 이 비동기로 flush 되기 전에 끊겨 큰 --json 출력이 잘린다.
  // exitCode 만 정하고 이벤트 루프가 자연 종료되게 둔다.
  process.exitCode = runUsage(args.slice(1));
} else if (command === "decisions") {
  process.exitCode = runDecisions(args.slice(1));
} else if (command === "devai") {
  // RPL-661: 네트워크 확인은 비동기다. 종료 코드만 정하고 자연 종료에 맡긴다(usage 와 같은 이유: 파이프 출력이 잘리지 않게).
  runDevaiStatus(args.slice(1)).then(code => {
    process.exitCode = code;
  });
} else if (command === "pr-finish") {
  runPrFinish(args.slice(1));
} else if (FACADE_COMMANDS.includes(command)) {
  process.exit(runFacade(command, args.slice(1), { repoRoot: findRepoRoot(), env: process.env }));
} else {
  usage(command ? `unknown command: ${command}` : "");
}

// RPL-334: scripts/pr-finish.mjs 로 인자를 그대로 넘기고 종료 코드·stdout·stderr 를 보존한다.
// 스크립트 위치는 심링크를 푼 이 파일 기준(findRepoRoot)이라 어느 cwd 에서 불러도 같다.
function runPrFinish(args) {
  const script = path.join(findRepoRoot(), "scripts", "pr-finish.mjs");
  const result = spawnSync(process.execPath, [script, ...args], { stdio: "inherit" });
  if (result.error) {
    process.stderr.write(`pr-finish 실행 실패: ${result.error.message}\n`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

// usage today: Claude 세션 JSONL 기반 부분 합계(Codex 미포함). 반환값은 종료 코드.
function runUsage(args) {
  return runUsageCommand(args, { env: process.env, stdout: process.stdout, stderr: process.stderr });
}

function runJiraTicket(args) {
  if (args.length !== 2 || args[0] !== "--json") {
    process.stderr.write("usage: oh-my-ai jira-ticket --json <runtime-protocol-json>\n");
    process.exit(2);
  }
  let input;
  try {
    input = JSON.parse(args[1]);
  } catch {
    process.stderr.write("jira-ticket input must be valid JSON\n");
    process.exit(2);
  }
  if (!['codex', 'claude'].includes(input.runtime) && input.event === 'start') {
    process.stderr.write("jira-ticket start runtime must be codex or claude\n");
    process.exit(2);
  }
  try {
    process.stdout.write(`${JSON.stringify(handleJiraTicketRuntimeInput(input))}\n`);
  } catch (error) {
    process.stderr.write(`jira-ticket runtime protocol failed: ${error.message}\n`);
    process.exit(2);
  }
}

// RPL-389: 결정 로그 대기 큐 수동 명령. list는 대기 건수·헤더만, clear는 큐를 비운다(결정 로그 기록 확인 후에만 쓴다).
function runDecisions(args) {
  const action = args[0] || "";
  if (action === "clear" && args.length === 1) {
    const result = clearOwnerDecisions(process.cwd());
    if (result.errorCode) {
      process.stderr.write(`decision queue was not cleared: state_error_code=${result.errorCode}\n`);
      return 1;
    }
    process.stdout.write("기록 안 된 Owner 결정 큐를 비웠습니다.\n");
    return 0;
  }
  if (action === "list" && (args.length === 1 || (args.length === 2 && args[1] === "--json"))) {
    const pending = pendingOwnerDecisions(process.cwd());
    if (args.length === 2) {
      process.stdout.write(`${JSON.stringify(pending)}\n`);
    } else {
      process.stdout.write(`기록 안 된 Owner 결정: ${pending.count}개\n`);
      for (const item of pending.items) process.stdout.write(`- ${item.header || "(헤더 없음)"}: ${item.answer_label} (${item.recorded_at})\n`);
    }
    return pending.errorCode ? 1 : 0;
  }
  process.stderr.write("usage: oh-my-ai decisions <list [--json]|clear>\n");
  return 2;
}

function runWorkView(args) {
  if (!(args.length === 1 && args[0] === "--stdin-json") && !(args.length === 2 && args[0] === "--stdin-json" && ["--relations", "--jira-observations"].includes(args[1]))) {
    process.stderr.write("usage: oh-my-ai work-view --stdin-json [--relations|--jira-observations]\n");
    process.exit(2);
  }

  let input;
  try {
    input = JSON.parse(readBoundedStdin(8 * 1024 * 1024));
  } catch (error) {
    if (error.code === "WORK_VIEW_INPUT_TOO_LARGE") {
      process.stderr.write("work-view input exceeds 8388608 bytes\n");
      process.exit(2);
    }
    process.stderr.write("work-view input must be valid JSON\n");
    process.exit(2);
  }

  let view;
  try {
    if (args[1] === "--jira-observations") {
      const normalized = jiraObservations(input.issues, input.observed_at);
      const observationNote = normalized.observation_time === null
        ? "확인 시각: UNKNOWN — 입력에서 유효한 시각을 확인할 수 없습니다."
        : "";
      const chronologyNote = normalized.source_updates_after_observation > 0
        ? `시간 불일치: 이슈 수정 시각이 확인 시각보다 늦은 ${normalized.source_updates_after_observation}건의 수정 시각을 UNKNOWN으로 표시했습니다.`
        : "";
      view = `조회 범위: PARTIAL — 수동 제공 관찰이며 Jira 자동 조회가 아닙니다.\n입력 범위 밖의 지원 관계(Parent·Blocks·Relates) 관찰: ${normalized.omitted_relation_observations}건; 표시하지 않은 기타 링크 관찰: ${normalized.unsupported_link_observations}건. 관찰 횟수이며 고유 관계 건수나 미조회 데이터 전체가 아닙니다.\n${[observationNote, chronologyNote].filter(Boolean).map(note => `${note}\n`).join("")}\n${formatWorkTree({items: normalized.items, relations: normalized.relations})}`;
    } else view = args.length === 2 ? formatWorkTree(input) : formatWorkStateObservationView(input);
  } catch (error) {
    process.stderr.write(`work-view input invalid: ${error.message}\n`);
    process.exit(2);
  }

  process.stdout.once("error", error => {
    // A downstream reader may intentionally close the pipe after a preview.
    if (error.code === "EPIPE") return;
    process.stderr.write(`work-view output failed: ${error.message}\n`);
    process.exitCode = 1;
  });
  process.stdout.write(`${view}\n`);
}

function runWorkStart(args) {
  if (args.length !== 2 || args[0] !== "--" || !args[1].trim()) {
    process.stderr.write("usage: oh-my-ai work-start -- <task>\n");
    process.exit(2);
  }
  // The public entry accepts exactly one argv task. Do not reconstruct it:
  // quoting and shell metacharacters are part of the caller's original task.
  const task = args[1];

  const repoRoot = findRepoRoot();
  const engine = path.join(repoRoot, "scripts", "work-start.sh");
  try {
    fs.accessSync(engine, fs.constants.X_OK);
  } catch {
    process.stderr.write(`work-start engine is unavailable: ${engine}\n`);
    process.exit(1);
  }

  // Keep the caller's cwd: work-start resolves the target repository from it.
  const result = spawnSync(engine, [], {
    cwd: process.cwd(),
    env: { ...process.env, TASK: task },
    stdio: "inherit",
  });
  if (result.error) {
    process.stderr.write(`work-start engine failed to start: ${result.error.message}\n`);
    process.exit(1);
  }
  const status = result.status ?? 1;
  if (status === 0) {
    const execution = workStartExecutionContext();
    const persistence = rememberWorkStartExecution(
      process.cwd(),
      execution.runtime,
      execution.sessionId,
      task,
    );
    if (persistence.errorCode) {
      process.stderr.write(`work-start execution state was not saved: state_error_code=${persistence.errorCode}\n`);
    }
  }
  process.exit(status);
}

function workStartExecutionContext() {
  if (process.env.CLAUDE_CODE_SESSION_ID) {
    return { runtime: "claude", sessionId: process.env.CLAUDE_CODE_SESSION_ID };
  }
  if (process.env.OH_MY_AI_WORK_START_RUNTIME === "codex" && process.env.OH_MY_AI_WORK_START_SESSION_ID) {
    return { runtime: "codex", sessionId: process.env.OH_MY_AI_WORK_START_SESSION_ID };
  }
  return { runtime: "", sessionId: "" };
}

function runHook(args) {
  const runtime = args[0] || "";
  const eventName = args[1] || "";
  const input = readStdin();

  if (runtime === "claude" && eventName === "PreToolUse") {
    // RPL-401: PR 병합 명령은 병합 경계(통합 브랜치·rebase·SHA 고정·Owner 확인 경로, required 저장소는 같은 HEAD 검수 결과)를 통과해야 한다. 판정 예외는 병합 관련 호출이면 거부한다(RPL-364, guard-failure-deny.mjs).
    const hookEvent = parseHookEvent(input);
    // RPL-142: 작성·검수 Agent의 모델·강도가 발효된 정책 밖이면 실행 전에 거부한다. 역할이 없는 Agent는 통과하고, 판정 예외는 두 역할에서만 거부다.
    const agentModelDeny = evaluateAgentModelGuard(hookEvent, process.env);
    if (agentModelDeny) {
      process.stdout.write(`${JSON.stringify(agentModelDeny)}\n`);
      process.exit(0);
    }
    // RPL-160: 조회·검수 Agent(ops-runner, independent-reviewer)의 Bash는 승인된 명령 목록 밖이면 실행 전에 거부한다. 다른 호출은 통과한다.
    const readonlyAgentDeny = evaluateReadonlyAgentBashGuard(hookEvent);
    if (readonlyAgentDeny) {
      process.stdout.write(`${JSON.stringify(readonlyAgentDeny)}\n`);
      process.exit(0);
    }
    try {
      enableHookBudget(); // RPL-533 Delta N-1: 시간 예산은 훅 진입점에서만 켠다.
      limitJudgingBy(budgetTimeout); // RPL-392: push·Jira 가드의 판정 시간도 같은 예산 안으로 자른다.
      const mergeDeny = evaluateMergeBoundaryGuard(hookEvent, process.env);
      if (mergeDeny) {
        process.stdout.write(`${JSON.stringify(mergeDeny)}\n`);
        process.exit(0);
      }
    } catch {
      // RPL-364: 병합 가드 판정 중 예외는 허용이 아니라 거부다. 병합과 무관한 호출은 막지 않는다.
      const mergeFailDeny = guardFailureDecision(hookEvent, "병합 가드", "merge");
      if (mergeFailDeny) {
        process.stdout.write(`${JSON.stringify(mergeFailDeny)}\n`);
        process.exit(0);
      }
    }
    // RPL-317: 승인 레벨 자기 상향 방지. RPL-364: 판정 중 예외는 관련 호출일 때만 거부한다.
    try {
      const approvalDeny = evaluateApprovalLevelGuard(hookEvent);
      if (approvalDeny) {
        process.stdout.write(`${JSON.stringify(approvalDeny)}\n`);
        process.exit(0);
      }
    } catch {
      const approvalFailDeny = guardFailureDecision(hookEvent, "승인 레벨 가드", "approval");
      if (approvalFailDeny) {
        process.stdout.write(`${JSON.stringify(approvalFailDeny)}\n`);
        process.exit(0);
      }
    }
    // RPL-500: 보호 브랜치(master·main·dev, PROTECTED_BRANCHES) push 차단을 전역 훅에도 건다. 프로젝트 settings 등록이 없는 저장소에서도 적용된다.
    // 판정 자체의 예외는 fail-closed(deny + 사유). 입력 JSON 파싱 실패는 push-guard-hook.mjs와 같이 판정 대상이 없어 통과시킨다.
    let pushDeny = null;
    try {
      pushDeny = evaluatePushGuard(parseHookEvent(input));
    } catch (error) {
      pushDeny = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `push 가드 내부 오류로 차단합니다: ${String(error?.message ?? error).slice(0, 80)} (RPL-185). ${GUARD_RECOVERY_HINT}`,
        },
      };
    }
    if (pushDeny) {
      process.stdout.write(`${JSON.stringify(pushDeny)}\n`);
      process.exit(0);
    }
    // Jira guard decides first; when it emits a decision, skip the Tech Hive gate so only one JSON answer is written.
    if (runJiraTrackingPreToolUse(input)) process.exit(0);
  }

  if (runtime === "claude" && eventName === "Stop") {
    // RPL-337: 영어 위주 보고는 한 번 한국어로 다시 쓰게 한다. 오류는 fail-open, 끄기: HARNESS_REPORT_LANG=any.
    const block = evaluateKoreanReportGuard(input, process.env);
    // RPL-389: 기록 안 된 Owner 결정 알림. Stop에서는 hookSpecificOutput을 쓰지 않고 systemMessage로만 보인다(advisory, 막지 않음).
    const decisionNotice = decisionNoticeFor(input);
    // RPL-555 #536: 실행 가능한 실무를 Owner 질문으로 넘긴 턴은 모델에게 READY 재점검을 block reason으로 전달한다.
    // 턴당 1회(stop_hook_active면 systemMessage만), 한국어 guard block이 있으면 그것만 낸다(block 하나 유지). 끄기: HARNESS_OWNER_HANDOFF_ADVISORY=off.
    const handoff = block ? null : evaluateOwnerHandoffAdvisory(input, process.env);
    const stopOutput = { ...(block || {}) };
    if (decisionNotice) stopOutput.systemMessage = [stopOutput.systemMessage, decisionNotice].filter(Boolean).join("\n");
    if (handoff) {
      stopOutput.systemMessage = [stopOutput.systemMessage, handoff.systemMessage].filter(Boolean).join("\n");
      if (handoff.decision === "block") {
        stopOutput.decision = handoff.decision;
        stopOutput.reason = handoff.reason;
      }
    }
    // RPL-351: 설명 없이 번호만 쓴 참조를 경고한다(advisory, 막지 않음). 끄기: HARNESS_BARE_REF_ADVISORY=off.
    const bareRef = evaluateBareReferenceAdvisory(input, process.env);
    if (bareRef) stopOutput.systemMessage = [stopOutput.systemMessage, bareRef.systemMessage].filter(Boolean).join("\n");
    if (Object.keys(stopOutput).length > 0) process.stdout.write(`${JSON.stringify(stopOutput)}\n`);
    process.exit(0);
  }

  if (
    runtime === "claude"
    && ["PostToolUse", "SessionEnd", "SessionStart"].includes(eventName)
  ) {
    let output = handleClaudeCheckpointHook(eventName, input, { env: process.env });
    // RPL-261: 위임 프롬프트 advisory는 PostToolUse에서만 덧붙인다. 차단하지 않는다.
    if (eventName === "PostToolUse") output = mergePromptPreflightAdvisory(output, input);
    if (eventName === "SessionStart") applySessionStartContext("claude", output);
    if (eventName === "SessionStart") appendAutoUpdateNote(output, input);
    if (eventName === "SessionStart") startSessionModelPolicyInstall();
    if (eventName === "SessionStart") appendCoreSkillNotice(output);
    if (eventName === "PostToolUse") {
      // RPL-389: AskUserQuestion 답 기록과 결정 로그 커밋 감지로 대기 큐를 갱신한다. 실패해도 도구 결과를 막지 않는다.
      try {
        decisionQueuePostToolUse(parseHookEvent(input));
      } catch {
        // fail-open
      }
      // Jira tracking is advisory and fail-open: a guard error never blocks the tool result, but is shown to the user.
      const tracking = jiraPostToolUseFields(parseHookEvent(input), { onFailure: () => logJiraGuardFailure(runtime, eventName) });
      // RPL-650: 확인 창을 거쳐 실행된 병합이면 감사 기록(merged 또는 ended)을 남기고 보고 안내를 덧붙인다. 실패해도 도구 결과를 막지 않는다.
      let ownerConfirmNote = null;
      try {
        ownerConfirmNote = ownerConfirmPostToolUse(parseHookEvent(input), { mergeTargetsOf: (command, cwd) => mergeTargets(command, cwd) });
      } catch {
        // fail-open
      }
      const systemMessage = [output.systemMessage, tracking.systemMessage].filter(Boolean).join("\n");
      writeClaudeHookOutput(eventName, {
        systemMessage: systemMessage || undefined,
        additionalContext: [output.additionalContext, tracking.additionalContext, ownerConfirmNote, safeCiWatchNotice(parseHookEvent(input))].filter(Boolean).join("\n\n"),
      });
    } else {
      writeClaudeHookOutput(eventName, output);
    }
    process.exit(0);
  }

  if (runtime === "claude" && eventName === "PreToolUse") {
    // RPL-161: direct Jira create guard. Runs in-process; errors fail open with one stderr warning.
    const jiraGuard = evaluateJiraCreateGuard(input, process.env);
    if (jiraGuard.warning) process.stderr.write(`${jiraGuard.warning}\n`);
    if (jiraGuard.output) {
      process.stdout.write(`${JSON.stringify(jiraGuard.output)}\n`);
      process.exit(0);
    }
    // RPL-196: Tech Hive publish gate. Child failure or timeout fails open.
    const gateScript = path.join(findRepoRoot(), "scripts", "tech-hive-publish-check.mjs");
    if (fs.existsSync(gateScript)) {
      const gate = spawnSync(process.execPath, [gateScript, "hook"], {
        input,
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: 4000,
      });
      if (gate.status === 0 && gate.stdout) process.stdout.write(gate.stdout);
      else if (gate.status !== 0 || gate.error) logHookFailure({ runtime, eventName, errorCode: childHookFailureCode(gate) });
    }
    process.exit(0);
  }

  let codexCheckpointOutput = {};
  if (
    runtime === "codex"
    && ["PostToolUse", "SessionEnd", "SessionStart", "UserPromptSubmit"].includes(eventName)
  ) {
    codexCheckpointOutput = handleCodexCheckpointHook(eventName, input, { env: process.env });
    // RPL-261: Codex apply_patch 결과의 위임 프롬프트 advisory. 차단하지 않는다.
    if (eventName === "PostToolUse") codexCheckpointOutput = mergePromptPreflightAdvisory(codexCheckpointOutput, input);
    if (eventName === "SessionStart") appendAutoUpdateNote(codexCheckpointOutput, input);
    if (eventName === "SessionStart") startSessionModelPolicyInstall();
    if (eventName !== "UserPromptSubmit") {
      if (eventName === "SessionStart") applySessionStartContext("codex", codexCheckpointOutput);
      writeHookOutput(eventName, codexCheckpointOutput);
      process.exit(0);
    }
  }

  if (eventName !== "UserPromptSubmit") {
    process.exit(0);
  }

  const format =
    runtime === "claude"
      ? "claude-json"
      : runtime === "codex"
        ? "codex-json"
        : "";

  if (!format) {
    logHookFailure({ runtime, eventName, errorCode: "hook_runtime_unsupported" });
    process.exit(0);
  }

  const repoRoot = findRepoRoot();
  const hookScript = path.join(repoRoot, "scripts", "prompt-routing-hook.mjs");
  if (!fs.existsSync(hookScript)) {
    logHookFailure({ runtime, eventName, errorCode: "hook_routing_script_missing" });
    process.exit(0);
  }

  const result = spawnSync(process.execPath, [hookScript, `--format=${format}`], {
    input,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });

  if (runtime === "codex") {
    writeMergedCodexPromptOutput(codexCheckpointOutput, result.stdout);
  } else {
    // RPL-389: Claude는 훅 응답 JSON이 하나여야 하므로 routing 출력에 알림을 합친다.
    // RPL-351: 직전 답변의 설명 없는 참조도 같은 JSON으로 AI에게 알린다(advisory, 막지 않음).
    const notice = [decisionNoticeFor(input), bareReferenceNextTurnNotice(input, process.env)].filter(Boolean).join("\n\n");
    process.stdout.write(mergeClaudePromptNotice(result.stdout, notice));
  }
  if (result.status !== 0 || result.error) {
    logHookFailure({
      runtime,
      eventName,
      errorCode: childHookFailureCode(result),
    });
  }

  process.exit(0);
}

// SessionStart 의 advisory 주입(backlog, preload)만 context.inject 로 게이트한다.
// 설정 실패: 기본값(on)으로 진행하고 경고는 세션당 한 번(SessionStart) 시스템 메시지로만 띄운다.
function applySessionStartContext(runtime, output) {
  const cfg = loadContextConfig(process.env);
  if (!cfg.ok) {
    logHookFailure({ runtime, eventName: "SessionStart", errorCode: cfg.errorCode });
    output.systemMessage = [output.systemMessage, CONFIG_FALLBACK_MESSAGE].filter(Boolean).join("\n\n");
  }
  if (cfg.inject === "off") return output;

  if (runtime === "claude") {
    const backlog = sessionStartBacklog();
    if (backlog) {
      output.additionalContext = [output.additionalContext, backlog].filter(Boolean).join("\n\n");
    }
  }
  try {
    const preload = buildPreloadBlock(findRepoRoot(), cfg.preload);
    if (preload.text) {
      output.additionalContext = [output.additionalContext, preload.text].filter(Boolean).join("\n\n");
    }
  } catch {
    // preload 실패는 주입을 생략할 뿐 hook 을 실패시키지 않는다.
    logHookFailure({ runtime, eventName: "SessionStart", errorCode: "hook_preload_failed" });
  }
  return output;
}

// 자동 최신화는 opt-in(OH_MY_AI_AUTO_UPDATE=1)이며, 실패해도 세션 시작을 막지 않는다.
// 적용된 경우에만 안내 한 줄을 systemMessage에 붙인다.
// 시작 종류(source)는 훅 입력에 있는 값만 그대로 넘긴다. 없거나 모르는 값이면 고정 설치본은 상태만 알리고 바뀌지 않는다.
function appendAutoUpdateNote(output, input) {
  try {
    const { message } = runSessionStartAutoUpdate({ env: process.env, source: parseHookEvent(input).source });
    // 갱신 결과와 설치 상태(진행 중·실패·불명확)를 모두 보여 준다. 빈 메시지면 아무것도 붙이지 않는다.
    if (message) {
      output.systemMessage = [output.systemMessage, message].filter(Boolean).join("\n");
    }
  } catch {
    // 자동 최신화 실패는 세션 시작에 영향을 주지 않는다.
  }
}

// RPL-205: ~/.claude/skills 에 Core Skill 링크가 빠졌으면 한 줄만 알린다. 실패해도 세션 시작을 막지 않는다(fail-open).
function appendCoreSkillNotice(output) {
  try {
    const claudeDir = process.env.CLAUDE_DIR || path.join(process.env.HOME || "", ".claude");
    const notice = coreSkillNotice({ claudeDir });
    if (notice) output.systemMessage = [output.systemMessage, notice].filter(Boolean).join("\n");
  } catch {
    // 안내 실패는 무시한다.
  }
}

function sessionStartBacklog() {
  const repoRoot = findRepoRoot();
  const backlog = path.join(repoRoot, "automation-backlog.md");
  try {
    return fs.existsSync(backlog) ? fs.readFileSync(backlog, "utf8") : "";
  } catch (error) {
    logHookFailure({ runtime: "claude", eventName: "SessionStart", errorCode: "hook_backlog_read_failed" });
    return "";
  }
}

// RPL-389: 기록 안 된 Owner 결정 알림 문구. 큐 읽기 실패는 알림 생략(fail-open).
function decisionNoticeFor(input) {
  try {
    const cwd = parseHookEvent(input).cwd;
    return formatDecisionNotice(pendingOwnerDecisions(typeof cwd === "string" && cwd ? cwd : process.cwd()));
  } catch {
    return "";
  }
}

function mergeClaudePromptNotice(stdout, notice) {
  if (!notice) return stdout || "";
  let parsed = {};
  if (stdout && stdout.trim()) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      return stdout;
    }
  }
  const base = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  const existing = base.hookSpecificOutput?.additionalContext;
  const hookSpecificOutput = {
    hookEventName: "UserPromptSubmit",
    ...(base.hookSpecificOutput || {}),
    additionalContext: [existing, notice].filter(Boolean).join("\n\n"),
  };
  return `${JSON.stringify({ ...base, hookSpecificOutput })}\n`;
}

// RPL-261: 프롬프트 advisory 문구를 기존 PostToolUse additionalContext 뒤에 붙인다. 실패하면 기존 출력만 낸다(fail-open).
function mergePromptPreflightAdvisory(output, input) {
  let advisory = "";
  try {
    advisory = evaluatePromptPreflightHook(input)?.hookSpecificOutput?.additionalContext || "";
  } catch {
    advisory = "";
  }
  if (!advisory) return output;
  const base = output && typeof output === "object" ? output : {};
  return { ...base, additionalContext: [base.additionalContext, advisory].filter(Boolean).join("\n") };
}

// RPL-334: push/PR 생성 뒤 CI 대기 안내. 알림 전용이며 실패하면 조용히 생략한다(fail-open).
function safeCiWatchNotice(event) {
  try {
    return ciWatchNotice(event);
  } catch {
    return "";
  }
}

function parseHookEvent(input) {
  try {
    const parsed = JSON.parse(String(input || ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// RPL-166: deny untracked sub-session/push/PR and incomplete Jira creates. An internal guard fault on a related call denies (RPL-364).
function runJiraTrackingPreToolUse(input) {
  // RPL-364: 판정 중 가드 내부 예외가 났고 Jira 대상 도구·push·PR 관련 호출이면 허용하지 않고 거부한다. 무관한 호출은 막지 않는다.
  const event = parseHookEvent(input);
  let failed = false;
  const payload = jiraPreToolUsePayload(event, {
    onFailure: (error) => {
      // 오류 분류는 guard-failure-deny.mjs 를 따른다.
      failed = !isCommandParseFailure(error);
      logJiraGuardFailure("claude", "PreToolUse");
    },
  });
  if (failed) {
    const jiraFailDeny = guardFailureDecision(event, "Jira 가드", "jira");
    if (jiraFailDeny) {
      process.stdout.write(`${JSON.stringify(jiraFailDeny)}\n`);
      return true;
    }
  }
  if (!payload) return false;
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  return true;
}

function logJiraGuardFailure(runtime, eventName) {
  try {
    logHookFailure({ runtime, eventName, errorCode: JIRA_GUARD_FAILURE_ERROR_CODE });
  } catch {
    // Telemetry must not turn a fail-open guard into a crash.
  }
}

function writeClaudeHookOutput(eventName, output) {
  writeHookOutput(eventName, output);
}

function writeHookOutput(eventName, output) {
  if (!output.systemMessage && !output.additionalContext) return;
  const payload = {};
  if (output.systemMessage) payload.systemMessage = output.systemMessage;
  if (output.additionalContext) {
    payload.hookSpecificOutput = {
      hookEventName: eventName,
      additionalContext: output.additionalContext,
    };
  }
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function writeMergedCodexPromptOutput(checkpointOutput, routingStdout) {
  let routingOutput = {};
  if (routingStdout?.trim()) {
    try {
      routingOutput = JSON.parse(routingStdout);
    } catch {
      process.stdout.write(routingStdout);
      return;
    }
  }
  const systemMessage = [
    checkpointOutput.systemMessage,
    routingOutput.systemMessage,
  ].filter(Boolean).join("\n\n");
  const additionalContext = [
    checkpointOutput.additionalContext,
    routingOutput.hookSpecificOutput?.additionalContext,
  ].filter(Boolean).join("\n\n");
  writeHookOutput("UserPromptSubmit", { systemMessage, additionalContext });
}

function runContextCheckpoint(args) {
  const action = args[0] || "";
  const wantsJson = args.includes("--json");
  let result;

  if (action === "status" && onlyOptions(args.slice(1), ["--json"])) {
    result = checkpointStatus({ cwd: process.cwd(), env: process.env });
  } else if (
    action === "handoff-preflight"
    && onlyOptions(args.slice(1), ["--json"])
  ) {
    result = checkpointHandoffPreflight({ cwd: process.cwd(), env: process.env });
  } else if (action === "handoff-preflight" &&
      ["--evidence-stdin", "--recorded-source"].includes(args[1]) &&
      args[2] === "--base-ref" && args[3] &&
      (args.length === 4 || (args.length === 5 && args[4] === "--json"))) {
    // The reference is the source recorded by the last checkpoint resolution. Stdin
    // evidence is only an assertion and must equal that record.
    let evidence = null;
    if (args[1] === "--evidence-stdin") {
      try {
        const parsed = JSON.parse(readBoundedStdin(64 * 1024));
        // JSON null must not read as "no evidence": it fails closed like malformed input.
        evidence = parsed === null ? undefined : parsed;
      } catch {
        evidence = undefined;
      }
    }
    const cwd = process.cwd();
    const recorded = checkpointStatus({ cwd, env: process.env }).source_identity ?? null;
    const sourceEvidence = verifyRecordedCheckpointSource({ cwd, baseRef: args[3], recorded, evidence });
    result = withSourceEvidence(checkpointHandoffPreflight({ cwd, env: process.env }), sourceEvidence);
  } else if (action === "resolve") {
    const resolution = args[1] || "";
    const sourceIndex = args.indexOf("--promotion-source");
    const promotionSourceRef = sourceIndex === -1 ? "" : args[sourceIndex + 1] || "";
    const epochIndex = args.indexOf("--epoch");
    const epochId = epochIndex === -1 ? "" : args[epochIndex + 1] || "";
    const evidenceRequested = args.includes("--evidence-stdin");
    const baseRefIndex = args.indexOf("--base-ref");
    const baseRef = baseRefIndex === -1 ? "" : args[baseRefIndex + 1] || "";
    const allowed = resolution.replace("-", "_") === "checkpointed"
      ? ["--json", "--promotion-source", promotionSourceRef, "--epoch", epochId, "--evidence-stdin", "--base-ref", baseRef]
      : ["--json", "--epoch", epochId, "--evidence-stdin", "--base-ref", baseRef];
    if (
      !["checkpointed", "no-update", "no_update"].includes(resolution)
      || !onlyOptions(args.slice(2), allowed)
      || (sourceIndex !== -1 && !promotionSourceRef)
      || (epochIndex !== -1 && !epochId)
      || evidenceRequested !== (baseRefIndex !== -1)
      || (baseRefIndex !== -1 && !baseRef)
    ) {
      contextCheckpointUsage();
    }
    let sourceEvidence;
    if (evidenceRequested) {
      let evidence;
      try {
        evidence = JSON.parse(readBoundedStdin(64 * 1024));
      } catch {
        // Missing, malformed or oversized evidence must not be reused.
      }
      sourceEvidence = verifyCheckpointSource({ cwd: process.cwd(), baseRef, evidence });
    }
    result = resolveCheckpoint({
      cwd: process.cwd(),
      resolution,
      promotionSourceRef,
      epochId,
      sourceEvidence,
      env: process.env,
    });
  } else {
    contextCheckpointUsage();
  }

  if (wantsJson) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    writeContextCheckpointText(action, result);
  }
  // "Not recorded" is an advisory allow (nothing to reuse), so it must not exit as a failure.
  const sourceRefused = result.source_evidence?.status === "NOT_REUSABLE"
    && result.source_evidence?.reason_code !== "checkpoint_source_not_recorded";
  process.exit(result.availability === "available" && !sourceRefused ? 0 : 1);
}

function onlyOptions(values, allowed) {
  const allowedSet = new Set(allowed);
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (!allowedSet.has(value)) return false;
    if (value === "--promotion-source" || value === "--epoch" || value === "--base-ref") index += 1;
  }
  return true;
}

function writeContextCheckpointText(action, result) {
  process.stdout.write(`availability: ${result.availability}\n`);
  process.stdout.write(`checkpoint_state: ${result.checkpoint_state ?? "unknown"}\n`);
  if (Number.isInteger(result.unresolved_count)) {
    process.stdout.write(`unresolved_count: ${result.unresolved_count}\n`);
  }
  if (result.unresolved_count > 1) {
    for (const epoch of result.unresolved_epochs || []) {
      process.stdout.write(`unresolved_epoch: ${epoch.epoch_id}\n`);
    }
  }
  if (result.resolution) process.stdout.write(`resolution: ${result.resolution}\n`);
  if (action === "handoff-preflight") {
    process.stdout.write(`context_checkpoint: ${result.context_checkpoint}\n`);
    process.stdout.write(result.allow_handoff === false
      ? "handoff: blocked (source evidence not reusable)\n"
      : "handoff: allowed (advisory; not a hard block)\n");
    if (result.checkpoint_state === "review_needed") {
      process.stdout.write("choices: checkpoint | no_update | continue_unresolved\n");
    }
  }
  if (result.source_evidence) {
    const { status, reason_code, approval_validity } = result.source_evidence;
    process.stdout.write(`source_evidence: ${status}${reason_code ? ` (${reason_code})` : ""}\n`);
    process.stdout.write(`approval_validity: ${approval_validity}\n`);
    process.stdout.write(`reuse_eligible: ${result.source_evidence.reuse_eligible}\n`);
  }
  if (result.manual_checkpoint_required) {
    process.stdout.write("manual_action: run a Manual Context Checkpoint review\n");
  }
}

function contextCheckpointUsage() {
  process.stderr.write("usage: oh-my-ai context-checkpoint status [--json]\n");
  process.stderr.write("       oh-my-ai context-checkpoint handoff-preflight [--recorded-source | --evidence-stdin] --base-ref <local-ref> [--json]\n");
  process.stderr.write("       oh-my-ai context-checkpoint resolve checkpointed --promotion-source <sanitized-ref> [--epoch <opaque-epoch-id>] [--evidence-stdin --base-ref <local-ref>] [--json]\n");
  process.stderr.write("       oh-my-ai context-checkpoint resolve no-update [--epoch <opaque-epoch-id>] [--evidence-stdin --base-ref <local-ref>] [--json]\n");
  process.exit(2);
}

function readBoundedStdin(limit) {
  const buffer = Buffer.allocUnsafe(limit + 1);
  let total = 0;
  while (true) {
    const count = fs.readSync(0, buffer, total, buffer.length - total, null);
    if (count === 0) break;
    total += count;
    if (total > limit) {
      const error = new Error("work-view input too large");
      error.code = "WORK_VIEW_INPUT_TOO_LARGE";
      throw error;
    }
  }
  return buffer.toString("utf8", 0, total);
}

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function findRepoRoot() {
  if (process.env.OH_MY_AI_HOME) return process.env.OH_MY_AI_HOME;

  const entrypoint = fs.realpathSync(process.argv[1] || fileURLToPath(import.meta.url));
  return path.resolve(path.dirname(entrypoint), "..");
}

function logHookFailure(details) {
  appendHookFailure(
    safeRepoRoot(),
    details.runtime,
    details.eventName,
    details.errorCode || "hook_failure_unknown",
    { productCwd: process.cwd() },
  );
}

function childHookFailureCode(result) {
  if (result.error) {
    const knownCode = new Set(["EACCES", "E2BIG", "ENOENT", "EPERM", "ETIMEDOUT"]);
    const code = knownCode.has(result.error.code) ? result.error.code.toLowerCase() : "unknown";
    return `hook_child_${code}`;
  }
  return Number.isSafeInteger(result.status)
    ? `hook_child_exit_${result.status}`
    : "hook_child_status_unknown";
}

function safeRepoRoot() {
  try {
    return findRepoRoot();
  } catch {
    return process.cwd();
  }
}

function usage(error) {
  if (error) process.stderr.write(`${error}\n`);
  process.stderr.write("usage: oh-my-ai hook <codex|claude> <event>\n");
  process.stderr.write("       oh-my-ai context-checkpoint <status|handoff-preflight|resolve> ...\n");
  process.stderr.write("       oh-my-ai work-start -- <task>\n");
  process.stderr.write("       oh-my-ai jira-ticket --json <runtime-protocol-json>\n");
  process.stderr.write("       oh-my-ai work-view --stdin-json [--relations|--jira-observations]\n");
  process.stderr.write("       oh-my-ai usage today [--group-by model|agent] [--json] [--root <dir>] [--arm <name>]\n");
  process.stderr.write("       oh-my-ai usage session [--session <id>] [--f1] [--json] [--root <dir>] [--arm <name>]\n");
  process.stderr.write("       oh-my-ai devai status [--json]   (devai 공개 주소 3곳 응답 확인, 읽기 전용)\n");
  process.stderr.write("       oh-my-ai pr-finish --repo <owner/repo> --pr <n> --sha <40-hex> [--dry-run] [--json]\n");
  process.stderr.write("       oh-my-ai install   (doctor → install-shared → install-dev-main-flow; 충돌 시 중단)\n");
  process.stderr.write("       oh-my-ai update    (clean + tracking branch → git pull --ff-only → install)\n");
  process.exit(error ? 2 : 0);
}
