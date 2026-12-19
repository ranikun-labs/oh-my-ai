#!/usr/bin/env node

import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { matchSkillCandidatesWithStatus } from "./lib/routing-status.mjs";
import { loadContextConfig } from "./lib/oh-my-ai-context.mjs";
import { needsJiraFirstDevelopmentPreflight } from "./lib/jira-first-development-intent.mjs";
import { isJiraTrackingOptedIn } from "./lib/jira-tracking-guard.mjs";
import { extractRoutingPrompt } from "./lib/routing-prompt-source.mjs";
import {
  appendAutomationCandidate,
  claimWorkStartSuggestion,
  getWorkStartExecutionStatus,
} from "./lib/work-start-execution-state.mjs";

const harnessRepositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const format = args.has("--format=routing-json")
  ? "routing-json"
  : args.has("--format=claude-json")
    ? "claude-json"
    : args.has("--format=codex-json")
      ? "codex-json"
      : args.has("--format=text")
        ? "text"
        : "codex-json";
const SKILL_CANDIDATE_LIMIT = 2;
const AUTOMATION_REPEAT_THRESHOLD = 3;

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  input += chunk;
});
process.stdin.on("end", () => {
  const event = parseInput(input);
  const originalPrompt = String(event.prompt || event.user_prompt || event.message || input || "");
  const prompt = extractRoutingPrompt(event, originalPrompt);
  if (prompt === null) {
    process.exit(0);
  }
  const runtime = format === "claude-json" ? "claude" : format === "codex-json" ? "codex" : "text";
  const sessionId = String(event.session_id || event.sessionId || "");
  // context.inject=off 는 advisory 주입만 끈다. 설정 실패는 기본값(on)으로 돌아간다.
  const inject = loadContextConfig(process.env).inject !== "off";
  // RPL-166 MINOR: the Jira-first hint is shown only in repositories that opted in to the Jira tracking guard.
  const jiraOptedIn = isJiraTrackingOptedIn(String(event.cwd || process.cwd()));
  const payload = buildPromptRoutingPayload(prompt, { runtime, sessionId, inject, originalPrompt, jiraOptedIn });

  if (format === "routing-json") {
    process.stdout.write(`${JSON.stringify(payload.routing, null, 2)}\n`);
    return;
  }

  if (!payload.context && !payload.systemMessage) {
    process.exit(0);
  }

  if (format === "claude-json" || format === "codex-json") {
    writeUserPromptSubmitJson(payload);
    return;
  }

  process.stdout.write(payload.systemMessage || payload.context);
  process.stdout.write("\n");
});

function writeUserPromptSubmitJson(payload) {
  const output = {};

  if (payload.systemMessage) {
    output.systemMessage = payload.systemMessage;
  }

  if (payload.context) {
    output.hookSpecificOutput = {
      hookEventName: "UserPromptSubmit",
      additionalContext: payload.context,
    };
  }

  process.stdout.write(JSON.stringify(output));
  process.stdout.write("\n");
}

function parseInput(input) {
  if (!input.trim()) return {};
  try {
    return JSON.parse(input);
  } catch {
    return {};
  }
}

function buildPromptRoutingPayload(prompt, options = {}) {
  const normalized = prompt.toLowerCase();
  const runtime = options.runtime;
  const sessionId = options.sessionId;
  // inject=false: 스킬 후보·toil/handoff/project-context 힌트·work-start 제안 같은 advisory 문구만 뺀다.
  // Jira-first 힌트는 injection 설정과 무관하게 opt-in 저장소에서만 켠다 (RPL-166): 비-opt-in 저장소에는 Jira 힌트를 보내지 않는다.
  // state 쓰기(toil 후보 기록)·실패 진단 문구·라우팅 경고도 계속 남긴다 (telemetry/진단은 설정과 무관).
  const inject = options.inject !== false;
  const explicitWorkStart = hasExplicitWorkStartInvocation(prompt, runtime);
  const executionStatus = getWorkStartExecutionStatus(process.cwd(), runtime, sessionId, prompt);
  const completedWorkStart = executionStatus.recent;

  // A Runtime can remove an explicit command token before a later
  // UserPromptSubmit event. Suppress only when the Engine supplied the same
  // runtime and session identifier; missing correlation deliberately fails open.
  const notes = [];
  if (executionStatus.errorCode) {
    notes.push(`- Work-start state warning: state_status=unavailable; state_error_code=${executionStatus.errorCode}. Prompt routing continues without post-execution suppression.`);
  }

  if (explicitWorkStart || completedWorkStart) {
    const routing = matchSkillCandidatesWithStatus(normalized, { limit: SKILL_CANDIDATE_LIMIT });
    return {
      context: notes.length ? ["[HARNESS:prompt-routing]", ...notes].join("\n") : "",
      systemMessage: "",
      routing: renderRoutingJson(routing),
    };
  }

  const firstLine = prompt.split(/\r?\n/, 1)[0].trimEnd();
  const originalFirstLine = String(options.originalPrompt ?? prompt).split(/\r?\n/, 1)[0].trimEnd();
  if (inject && firstLine === originalFirstLine && /^(?:\/goal[ \t]+\$dev-main-flow|\$dev-main-flow[ \t]+\/goal)(?:[ \t]+\/(?:senior|resume|f1|한글화))*$/i.test(firstLine)) {
    notes.push("- Goal Prompt Preflight (advisory): use the existing dev-main-flow first-assignment check for an approved Goal. Reuse the prior check on an unchanged resume. This hint grants no execution authority.");
  }

  let workStartSuggestion = null;

  if (options.jiraOptedIn === true && needsJiraFirstDevelopmentPreflight(prompt)) {
    notes.push("- Jira-first development preflight (advisory only): for trackable new work or an existing approved development objective, use the connected read-only Jira search capability before implementation; reuse a verified matching Primary Issue. If the search succeeds completely with no suitable Issue, prepare the existing Ticket Contract and Create Preview candidate for human approval; a failed, partial, or unavailable search is not evidence of no Issue. Similar or ambiguous matches require resolution, not creation. Inspect applicable Skill contracts; do not implicitly invoke jira-work or work-start. This hint never approves Jira Create/Update or Git Write.");
  }

  if (hasToilSignal(prompt, normalized)) {
    const candidateResult = appendAutomationCandidate(harnessRepositoryRoot, prompt, { productCwd: process.cwd() });
    if (candidateResult.persisted) {
      if (inject) notes.push("- Toil signal: a prompt digest was stored under the user-local oh-my-ai state root. Promote only user-confirmed items to `automation-backlog.md`; nudge only if the flow is recurring, stable, and worth automating. Do not create automation before user confirmation.");
      // RPL-383: count is per normalized intent (hash only), so paraphrased repeats add up.
      const repeatCount = candidateResult.intent?.count ?? 0;
      if (inject && repeatCount >= AUTOMATION_REPEAT_THRESHOLD) {
        notes.push(`- Automation candidate: the same request intent has been recorded ${repeatCount} times (rule of three: threshold ${AUTOMATION_REPEAT_THRESHOLD}; counted by normalized intent hash, no text stored). Propose automation to the user; do not create it before confirmation.`);
      }
    } else {
      const errorCode = candidateResult.errorCode || "state_write_failed";
      const outcomeUncertain = ["state_publish_durability_unknown", "state_lock_release_failed"].includes(errorCode);
      const stateStatus = outcomeUncertain ? "unconfirmed" : "unavailable";
      const persistenceMessage = outcomeUncertain
        ? "candidate persistence could not be confirmed; state may be visible. Reconcile before retrying."
        : "no candidate digest was stored.";
      notes.push(`- Toil signal: ${persistenceMessage} state_status=${stateStatus}; state_error_code=${errorCode}. Prompt routing continues without relying on candidate state.`);
    }
  }

  // RPL-352: advisory only. Routes repeated/structural complaints to a harness-improvement proposal; never creates a ticket.
  if (inject && hasComplaintSignal(prompt)) {
    notes.push("- Complaint signal (advisory): the user voiced an inconvenience. If it is repeated or structural (2+ times, a rule or tool defect, likely to recur in other sessions), propose a harness-improvement ticket after judgment; if it is a one-off preference, handle it in this session and do not create a ticket. Criteria: skills/harness-automation/SKILL.md. Propose only; do not create tickets automatically.");
  }

  const handoff = inject && hasHandoffSignal(prompt, normalized);
  const pr = inject && hasPrSignal(prompt, normalized);
  const legacyHandoffNudged = handoff || pr;
  if (legacyHandoffNudged) {
    const prSuffix = pr ? " For PR creation, verify first and also consider whether the `project-context` CONTEXT CHECKPOINT needs updating." : "";
    notes.push(
      "- Handoff/PR signal: consider the `handoff-prompt` skill for a short, confirmed next-session export." + prSuffix
    );
  }

  if (inject && hasProjectContextSignal(prompt, normalized)) {
    notes.push("- Project context signal: consider `project-context` CREATE/UPDATE before proceeding; a durable context checkpoint must include decision background, not only a task list.");
  }

  if (
    inject
    && (runtime === "claude" || runtime === "codex")
    && hasWorkStartIntentSignal(prompt, normalized)
  ) {
    workStartSuggestion = buildWorkStartSuggestion(prompt, options.runtime);
    if (workStartSuggestion) {
      notes.push(workStartSuggestion.context);
      if (workStartSuggestion.errorCode) {
        notes.push(`- Work-start suggestion state warning: state_status=unavailable; state_error_code=${workStartSuggestion.errorCode}. Suggestion remains available and may repeat.`);
      }
    }
  }

  const excludeSkillNames = legacyHandoffNudged ? ["handoff-prompt"] : [];
  const routedCandidates = matchSkillCandidatesWithStatus(normalized, {
    excludeSkillNames,
    limit: SKILL_CANDIDATE_LIMIT,
  });
  if (routedCandidates.status === "unavailable") {
    notes.push(
      `- Skill routing unavailable: routing_status=unavailable; routing_error_code=${routedCandidates.errorCode}; skill_candidates=[]. ${routedCandidates.warnings.join(" ")}`,
    );
  } else {
    for (const warning of routedCandidates.warnings) {
      notes.push(`- Skill routing warning: ${warning}`);
    }
  }

  // RPL-113: 부정·불명확 절에서 나온 스킬은 실행 후보가 아니다. 진단으로만 알린다.
  if (inject && routedCandidates.status !== "unavailable") {
    const diagnostics = routedCandidates.diagnostics || [];
    const negatedNames = diagnostics.filter(d => d.negated && !d.ambiguous).map(d => `\`${d.name}\``);
    const ambiguousNames = diagnostics.filter(d => d.ambiguous).map(d => `\`${d.name}\``);
    if (negatedNames.length > 0) {
      notes.push(`- Skill routing negation: ${negatedNames.join(", ")} is recognized as a prohibited request (실행 금지 요청으로 인식). It is excluded from executable candidates. Do not execute.`);
    }
    if (ambiguousNames.length > 0) {
      notes.push(`- Skill routing ambiguous: ${ambiguousNames.join(", ")} appears in both prohibited and affirmative clauses. Excluded from executable candidates; ask the user to clarify before any execution.`);
    }
  }

  if (inject && routedCandidates.candidates.length > 0) {
    const rendered = routedCandidates.candidates
      .map(candidate => `\`${candidate.name}\` (matched: ${candidate.matched.join(", ")})`)
      .join(", ");
    notes.push(
      `- Skill routing candidates: ${rendered}. routing_status=${routedCandidates.status}. Do not auto-execute skills; inspect fit before applying.`,
    );
  }

  if (notes.length === 0 && !workStartSuggestion) {
    return { context: "", systemMessage: "", routing: renderRoutingJson(routedCandidates) };
  }

  const context = notes.length === 0 ? "" : [
    "[HARNESS:prompt-routing]",
    "The latest user prompt contains harness routing signals. Treat these as non-executing context before continuing:",
    ...notes,
  ].join("\n");

  return {
    context,
    systemMessage: workStartSuggestion ? workStartSuggestion.systemMessage : "",
    routing: renderRoutingJson(routedCandidates),
  };
}

function renderRoutingJson(routing) {
  return {
    routing_status: routing.status,
    routing_error_code: routing.errorCode,
    skill_candidates: routing.candidates.map(candidate => ({
      name: candidate.name,
      matched: candidate.matched,
    })),
    // 진단 층 (RPL-113): 실행 후보가 아니다.
    negated_skills: (routing.diagnostics || []).filter(d => d.negated && !d.ambiguous).map(d => d.name),
    ambiguous_skills: (routing.diagnostics || []).filter(d => d.ambiguous).map(d => d.name),
    mentioned_skills: (routing.diagnostics || []).filter(d => d.mentioned).map(d => d.name),
    warnings: routing.warnings,
  };
}

function buildWorkStartSuggestion(prompt, runtime) {
  const normalizedPrompt = prompt.replace(/\s+/g, " ").trim();
  if (!normalizedPrompt) return "";

  const promptHash = crypto.createHash("sha256").update(normalizedPrompt).digest("hex");
  const claim = claimWorkStartSuggestion(process.cwd(), runtime, promptHash);
  if (claim.persisted && !claim.claimed) return "";
  const commandName = runtime === "codex" ? "$work-start" : "/work-start";
  const command = `${commandName} <작업 내용>`;

  const systemMessage = [
    "Suggested by oh-my-ai: Work-start",
    "",
    "이 요청은 구현 전에 관련 코드와 영향 범위를 정리하는 작업에 적합할 수 있습니다.",
    "",
    "Work-start는 로컬 Artifact를 생성합니다.",
    "아직 Work-start는 실행되지 않았습니다.",
    "",
    "실행하려면 명령 뒤에 작업 내용을 직접 입력하세요:",
    command,
    "",
    "사용하지 않으려면 현재 요청을 그대로 계속하세요.",
  ].join("\n");

  const context = [
    "- Suggested by oh-my-ai: Work-start",
    "",
    "  이 요청은 범위와 관련 Context를 먼저 정리하는 작업에 적합할 수 있습니다.",
    "",
    "  Work-start can:",
    "  - find related Skill and local Repository Context candidates",
    "  - summarize scope, cautions, and context gaps",
    "  - generate a Structured Handoff Candidate",
    "",
    "  Consent boundary:",
    "  - state: SUGGESTED",
    "  - Work-start는 로컬 Artifact를 생성합니다",
    "  - 아직 Work-start는 실행되지 않았습니다",
    "  - no Work-start Engine has run",
    "  - no local Artifact has been created",
    "  - Suggestion text is not a tool instruction",
    "  - Suggestion text is not a Skill invocation request",
    "  - Suggestion text is not Engine consent",
    "",
    "  실행하려면 사용자가 다음 명시 명령 뒤에 작업 내용을 직접 입력해야 합니다:",
    `  ${command}`,
    "",
    "  사용하지 않으려면 현재 요청을 그대로 계속하세요.",
    `  Do not run \`${commandName}\`, \`make work-start\`, \`scripts/work-start.sh\`, or the Work-start Skill from this suggestion.`,
    "  Do not suggest Work-start again for this same user request.",
  ].join("\n");

  return { context, systemMessage, errorCode: claim.errorCode };
}

function hasExplicitWorkStartInvocation(prompt, runtime) {
  const trimmed = prompt.trim();
  if (runtime === "claude") {
    return /^\/work-start(?:\s|$)/.test(trimmed);
  }
  if (runtime === "codex") {
    return /^\$work-start(?:\s|$)/.test(trimmed);
  }
  return false;
}

function hasToilSignal(prompt, normalized) {
  const directSignals = [
    "매번",
    "맨날",
    "귀찮",
    "자동으로",
    "자동화",
    "반복",
    "스킬로",
    "커맨드로",
  ];
  if (directSignals.some(signal => prompt.includes(signal))) return true;
  if (/\b(automate|automation|repetitive|again and again|every time)\b/.test(normalized)) return true;

  // "또" is common in normal Korean prose, so require nearby toil-like context.
  return /또\s*(해야|하네|하는|같은|반복|수동|놓쳤|까먹|실수|귀찮)/.test(prompt);
}

// RPL-352: complaint/inconvenience phrases. Quoted (`>`) lines, fenced code, and inline code are not evidence.
const COMPLAINT_SIGNALS = ["못 알아", "못알아", "왜 이래", "왜이래", "또 이래", "또이래", "불편", "짜증", "헷갈"];

function stripQuotedAndCode(prompt) {
  const kept = [];
  let fence = null;
  for (const line of prompt.split(/\r?\n/)) {
    const marker = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      // Unclosed fences stay excluded to the end (fail-closed for advisory matching).
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (/^[ \t]*>/.test(line)) continue;
    kept.push(line.replace(/`[^`\n]*`/g, " "));
  }
  return kept.join("\n");
}

function hasComplaintSignal(prompt) {
  const text = stripQuotedAndCode(prompt);
  return COMPLAINT_SIGNALS.some(signal => text.includes(signal));
}

function hasHandoffSignal(prompt, normalized) {
  if (/(핸드오프|handoff|인수인계|토스|넘겨|넘긴|넘길|새 세션|다른 세션)/i.test(prompt)) return true;
  return /\bcodex\b/.test(normalized) && /(넘겨|넘긴|넘길|토스|핸드오프|새 세션|다른 세션|전환|handoff|continue|resume)/i.test(prompt);
}

function hasPrSignal(prompt, normalized) {
  if (/(pr|pull request|풀리퀘).{0,20}(만들|생성|올려|열어|create|open)/i.test(prompt)) return true;
  if (/(만들|생성|올려|열어|create|open).{0,20}(pr|pull request|풀리퀘)/i.test(prompt)) return true;
  return /\bgh\s+pr\s+create\b/.test(normalized);
}

function hasProjectContextSignal(prompt, normalized) {
  if (/(context 없|컨텍스트 없|맥락 없|이 서비스 처음|새 서비스|새 도메인|처음.{0,10}서비스|처음.{0,10}도메인)/i.test(prompt)) return true;
  if (/(하네스\s*(context|컨텍스트)|(context|컨텍스트)\s*기능|docs\/context|project-context)/i.test(prompt)) return true;
  if (/(설계|결정|맥락|컨텍스트).{0,24}(파일|문서|저장|정리|남겨|기록)/i.test(prompt)) return true;
  if (/(파일|문서|저장|정리|남겨|기록).{0,24}(설계|결정|맥락|컨텍스트)/i.test(prompt)) return true;
  return /\b(no|without|missing)\s+(project\s+)?context\b/.test(normalized);
}

function hasWorkStartIntentSignal(prompt, normalized) {
  if (/(다른\s*세션에\s*넘길\s*수\s*있게\s*정리|작업\s*지시문으로\s*만들|관련\s*(문서|코드|범위).{0,20}먼저\s*모아|handoff\s*(prep|prepare|packet|candidate)|prepare\s*(a\s*)?handoff|turn\s*this\s*into\s*a\s*work\s*instruction)/i.test(prompt)) {
    return true;
  }

  const hasPreparationIntent = /(시작하기\s*전에|구현\s*전에|수정\s*전에|먼저|착수\s*전에|넘기기\s*전에|before\s*(implementing|coding|editing|starting)|prior\s*to\s*(implementation|coding)|first\b)/i.test(prompt);
  const hasWorkStartObject = /(범위|영향\s*범위|관련\s*코드|관련\s*문서|결정\s*문서|컨텍스트|context|handoff|핸드오프|다른\s*세션|scope|impact|related\s*(code|docs|documents)|decision\s*(doc|record)|work-start)/i.test(prompt);

  if (!hasPreparationIntent || !hasWorkStartObject) return false;

  if (/(이\s*버그\s*고쳐|이\s*함수\s*설명|테스트\s*하나\s*추가|이\s*에러가\s*뭐야|코드\s*리뷰|fix\s*this\s*bug|explain\s*this\s*function|add\s*a\s*test|what\s*is\s*this\s*error|review\s*this\s*code)/i.test(prompt)) {
    return false;
  }

  return true;
}
