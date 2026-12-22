import {
  applyJiraCreateResult,
  applyJiraIntentResult,
  applyJiraReadResult,
  applyJiraOriginResult,
  applyJiraPreviewApproval,
  applyJiraSearchResult,
  beginJiraTicketCreateWorkflow,
} from "./jira-ticket-create-workflow.mjs";
import { handleJiraTicketBundleInput } from "./jira-ticket-bundle.mjs";
// 정본 승인 레벨 해석은 facade를 import만 한다(facade는 수정하지 않는다).
import { approvalLevel } from "./oh-my-ai-facade.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RANK = { careful: 0, report: 1, delegate: 2 };

// 설치 폴더는 scripts/oh-my-ai.mjs의 findRepoRoot()와 같은 순서로 정한다: OH_MY_AI_HOME, 없으면 이 파일 위치의 상위(scripts/lib → 설치 폴더).
export function defaultRepoRoot(env = process.env) {
  if (env.OH_MY_AI_HOME) return env.OH_MY_AI_HOME;
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function profileReadable(repoRoot, profile) {
  try {
    fs.readFileSync(path.join(repoRoot, "profiles", "local", profile, "PROFILE.md"), "utf8");
    return true;
  } catch {
    return false;
  }
}

// 설정 해석 결과. ctx.configuredLevel은 시험이 해석 결과를 인자로 주입하는 통로다(운영 호출은 쓰지 않는다).
// 프로필 이름을 줬는데 프로필 파일을 못 읽으면 careful이다. 잘못된 설정도 careful이다.
export function configuredApprovalLevel(ctx = {}) {
  if (typeof ctx.configuredLevel === "string") return RANK[ctx.configuredLevel] === undefined ? "careful" : ctx.configuredLevel;
  const env = ctx.env ?? process.env;
  const repoRoot = ctx.repoRoot ?? defaultRepoRoot(env);
  const resolved = approvalLevel(repoRoot, env);
  if (resolved.invalid !== undefined) return "careful";
  if (env.HARNESS_PROFILE && resolved.source !== "env" && !profileReadable(repoRoot, env.HARNESS_PROFILE)) return "careful";
  return resolved.value;
}

// 입력 요청 레벨은 설정보다 엄격한 쪽으로만 낮출 수 있다. 입력이 없으면 undefined(건별 승인)을 유지한다.
// 알 수 없는 입력 값은 careful이다.
export function capApprovalLevel(requested, configured) {
  if (requested === undefined) return undefined;
  const asked = RANK[requested] === undefined ? "careful" : requested;
  return RANK[configured] < RANK[asked] ? configured : asked;
}

function withCappedLevel(state, configured) {
  if (!state || typeof state !== "object" || state.approval_level === undefined) return state;
  return { ...state, approval_level: capApprovalLevel(state.approval_level, configured) };
}

/** Canonical runtime bridge: JSON in/out, semantic Jira actions only. ctx는 테스트가 설정 값을 주입하는 용도다. */
export function handleJiraTicketRuntimeInput(input, ctx = {}) {
  switch (input?.event) {
    case "bundle_start":
    case "bundle_search_result":
    case "bundle_approval":
    case "bundle_create_result":
      return handleJiraTicketBundleInput(input);
    case "start": {
      const configured = configuredApprovalLevel(ctx);
      const level = input.approval_level === undefined ? undefined : capApprovalLevel(input.approval_level, configured);
      return beginJiraTicketCreateWorkflow({ ...input, approval_level: level });
    }
    case "search_result":
      // 검색 단계도 저장된 state 값이 아니라 지금 해석한 설정으로 다시 제한한다.
      return applyJiraSearchResult(withCappedLevel(input.state, configuredApprovalLevel(ctx)), input.result);
    case "approval":
      return applyJiraPreviewApproval(input.state, input.approval);
    case "create_result":
      return applyJiraCreateResult(input.state, input.result);
    case "intent_result":
      return applyJiraIntentResult(input.state, input.result);
    case "read_result":
      return applyJiraReadResult(input.state, input.result);
    case "origin_result":
      return applyJiraOriginResult(input.state, input.result);
    default:
      throw new Error("jira-ticket event must be start, search_result, approval, intent_result, create_result, read_result, or origin_result");
  }
}
