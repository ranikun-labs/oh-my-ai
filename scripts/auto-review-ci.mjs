#!/usr/bin/env node
// RPL-541: GitHub Actions 에서 Owner 가 라벨로 고른 PR 1건에 대해 Anthropic Messages API 를 1회 호출하는 advisory transport.
// 원칙:
// - 결과는 병합 자격 없는 advisory 다(advisory:true, receipt_recorded:false). 검수 영수증(review-receipt)을 쓰지 않는다.
// - 변경 파일 중 하나라도 보호 경로면 API 를 호출하지 않는다(BLOCKED → MANUAL).
// - API Key 는 환경 변수 ANTHROPIC_API_KEY 에서만 읽는다. 출력·결과·오류 어디에도 쓰지 않고 오류 원문도 싣지 않는다.
// - 호출은 1회, 재시도 0회. 추론 강도는 output_config.effort 로 medium 고정 요청하고, 관측 강도는 항상 null(UNKNOWN)이다.
// - 비용 금액은 계산하지 않는다(가격표 검증 불가). 토큰만 기록한다.
// 사용: node scripts/auto-review-ci.mjs --repo <owner/repo> --pr <N> --head <40자 SHA> --base <40자 SHA> [--out-json <경로>] [--out-md <경로>]
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isProtectedAutoPath } from "./lib/auto-review.mjs";
import { buildReviewRequest, classifyApiFailure, parseReviewResponse } from "./lib/auto-review-request.mjs";
import { isValidRepo } from "./lib/auto-review-advisory.mjs";

export const API_URL = "https://api.anthropic.com/v1/messages";
// RPL-541: effort(output_config)는 문서 예제 버전 2026-10-21 에서 확인된 값이다. 이 버전은 temperature/top_p/top_k 를 제거했고 우리는 보내지 않는다.
export const ANTHROPIC_VERSION = "2026-10-21";
// 모델: 코드에 고정하지 않는다. 모델 선택은 비공개 정책과 Environment 변수 AI_REVIEW_MODEL 몫이다. 미설정·형식 오류면 호출하지 않는다(NOT_RUN).
export const MODEL_FORMAT = /^claude-[a-z0-9.-]{1,64}$/;
// thinking 이 켜진 모델은 thinking 과 본문을 합쳐 max_tokens 를 쓴다. 1024 면 잘리므로 4096 으로 올린다.
export const MAX_TOKENS = 4096;
// 추론 강도 요청값. 관측값은 응답에서 얻지 못하므로 항상 null(UNKNOWN)이다.
export const EFFORT_REQUESTED = "medium";
export const MAX_INPUT_BYTES = 200000;
const FULL_SHA = /^[0-9a-f]{40}$/;
const TIMEOUT_MS = 120000;
const ADVISORY_HEADLINE = "ADVISORY — 병합 자격 없음, 독립 검수 영수증 아님";

function defaultGit(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function base(extra) {
  return {
    advisory: true,
    receipt_recorded: false,
    status: "ERROR",
    reason: null,
    repo: null,
    pr: null,
    head_sha: null,
    verdict: null,
    findings: null,
    findings_count: null,
    model: { requested: null, observed: null },
    effort: { requested: null, observed: null },
    usage: { input_tokens: null, output_tokens: null },
    cost: "UNKNOWN",
    api_calls: 0,
    failure: null,
    ...extra,
  };
}

// 키 문자열이 결과에 섞였을 때를 대비한 마지막 방어선. 정상 경로에서는 키를 결과에 넣지 않는다.
function scrub(result, key) {
  if (typeof key !== "string" || key === "") return result;
  const text = JSON.stringify(result);
  return text.includes(key) ? JSON.parse(text.split(key).join("[REDACTED]")) : result;
}

export async function runAutoReviewCi({ repo, pr, headSha, baseSha, env = {}, fetchImpl, git = defaultGit, policy } = {}) {
  const key = typeof env.ANTHROPIC_API_KEY === "string" ? env.ANTHROPIC_API_KEY : "";
  const ctx = { repo: isValidRepo(repo) ? repo : null, pr: Number.isInteger(pr) && pr > 0 ? pr : null, head_sha: FULL_SHA.test(headSha ?? "") ? headSha : null };
  const out = (extra) => scrub(base({ ...ctx, ...extra }), key);

  if (!ctx.repo || !ctx.pr || !ctx.head_sha || !FULL_SHA.test(baseSha ?? "")) {
    return out({ status: "BLOCKED", reason: "입력 확인 불가(저장소·PR 번호·고정 HEAD·base SHA 형식 오류)" });
  }

  let files;
  try {
    const names = git(["diff", "--name-only", "--no-renames", "-z", `${baseSha}...${headSha}`]).split("\0").filter((s) => s !== "");
    files = names.map((path) => ({ path, patch: git(["diff", "--no-renames", `${baseSha}...${headSha}`, "--", path]) }));
  } catch {
    return out({ status: "BLOCKED", reason: "git 으로 변경 파일·patch 를 얻지 못함(판정 불가)" });
  }
  if (files.length === 0) return out({ status: "BLOCKED", reason: "변경 파일 확인 불가" });

  const prot = files.filter((f) => (policy === undefined ? isProtectedAutoPath(f.path) : isProtectedAutoPath(f.path, policy)));
  if (prot.length > 0) {
    return out({ status: "BLOCKED", reason: `보호 경로 포함(AUTO 불가, MANUAL): ${prot.slice(0, 3).map((f) => f.path).join(", ")}` });
  }

  const model = typeof env.AI_REVIEW_MODEL === "string" ? env.AI_REVIEW_MODEL.trim() : "";
  if (!MODEL_FORMAT.test(model)) return out({ status: "NOT_RUN", reason: "모델 미설정(AI_REVIEW_MODEL)" });
  ctx.model = { requested: model, observed: null };

  ctx.effort = { requested: EFFORT_REQUESTED, observed: null };
  const built = buildReviewRequest({ pr: ctx.pr, headSha, files, model, effort: EFFORT_REQUESTED, maxInputBytes: MAX_INPUT_BYTES, maxTokens: MAX_TOKENS });
  if (built.blocked) return out({ status: "BLOCKED", reason: built.reason });

  if (key === "") return out({ status: "NOT_RUN", reason: "키 없음(ANTHROPIC_API_KEY 미설정)" });

  let res;
  try {
    res = await fetchImpl(API_URL, {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION, "content-type": "application/json" },
      body: JSON.stringify(built.request),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // 오류 원문은 싣지 않는다.
    return out({ status: "ERROR", reason: "네트워크 오류", api_calls: 1, failure: classifyApiFailure({ networkError: true }) });
  }

  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const message = typeof payload?.error?.message === "string" ? payload.error.message : "";
    return out({ status: "ERROR", reason: `API 오류 상태 ${res.status}`, api_calls: 1, failure: classifyApiFailure({ status: res.status, message }) });
  }

  const parsed = parseReviewResponse(payload, built.meta.changedPaths);
  const intOrNull = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
  const usage = { input_tokens: intOrNull(payload?.usage?.input_tokens), output_tokens: intOrNull(payload?.usage?.output_tokens) };
  if (parsed.status !== "OK") {
    return out({ status: "ERROR", reason: `응답 검증 실패: ${parsed.reason}`, api_calls: 1, usage, model: { requested: model, observed: parsed.model } });
  }
  const c = parsed.counts;
  return out({
    status: "COMPLETED",
    reason: parsed.reason,
    api_calls: 1,
    verdict: parsed.verdict,
    findings: c,
    findings_count: c.blocker + c.major + c.minor,
    // 관측 모델은 응답 model 필드만, 관측 강도는 항상 null(UNKNOWN).
    model: { requested: model, observed: parsed.model },
    effort: { requested: EFFORT_REQUESTED, observed: parsed.effortObserved },
    usage,
  });
}

// ERROR 만 종료 코드 1(코멘트 step 은 if: always() 라 그래도 실행된다). NOT_RUN·BLOCKED 는 정상 종료다.
export const exitCodeFor = (result) => (result?.status === "ERROR" ? 1 : 0);

const show = (v) => (v === null || v === undefined ? "UNKNOWN" : String(v));

export function renderComment(r) {
  return [
    // 숨은 마커: 워크플로가 같은 HEAD 의 재호출을 막는 데 쓴다.
    `<!-- auto-review-advisory head=${show(r.head_sha)} -->`,
    ADVISORY_HEADLINE,
    "",
    `- 상태: ${r.status}${r.reason ? ` (${r.reason})` : ""}`,
    `- HEAD SHA: ${show(r.head_sha)}`,
    `- verdict: ${show(r.verdict)}`,
    `- findings 수: ${show(r.findings_count)}${r.findings ? ` (blocker ${r.findings.blocker}, major ${r.findings.major}, minor ${r.findings.minor})` : ""}`,
    `- 요청 모델: ${show(r.model?.requested)}`,
    `- 관측 모델: ${show(r.model?.observed)}`,
    `- 토큰: 입력 ${show(r.usage?.input_tokens)} / 출력 ${show(r.usage?.output_tokens)}`,
    `- 추론 강도: 요청 ${show(r.effort?.requested)} / 실제 ${show(r.effort?.observed)}`,
    "- 비용 금액: UNKNOWN",
    "",
  ].join("\n");
}

function parseArgs(argv) {
  const allowed = new Set(["--repo", "--pr", "--head", "--base", "--out-json", "--out-md"]);
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!allowed.has(argv[i]) || argv[i + 1] === undefined) throw new Error("알 수 없는 옵션 또는 값 누락");
    o[argv[i].slice(2)] = argv[i + 1];
  }
  return o;
}

async function main() {
  let a;
  try {
    a = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
  const result = await runAutoReviewCi({
    repo: a.repo,
    pr: Number(a.pr),
    headSha: a.head,
    baseSha: a.base,
    env: process.env,
    fetchImpl: globalThis.fetch,
  });
  const json = `${JSON.stringify(result, null, 2)}\n`;
  if (a["out-json"]) writeFileSync(a["out-json"], json);
  if (a["out-md"]) writeFileSync(a["out-md"], renderComment(result));
  process.stdout.write(json);
  process.exitCode = exitCodeFor(result);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
