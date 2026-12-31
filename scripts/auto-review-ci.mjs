#!/usr/bin/env node
// RPL-541: GitHub Actions 에서 Owner 가 라벨로 고른 PR 1건에 대해 Anthropic Messages API 를 1회 호출하는 advisory transport.
// 원칙:
// - 결과는 병합 자격 없는 advisory 다(advisory:true, receipt_recorded:false). 검수 영수증(review-receipt)을 쓰지 않는다.
// RPL-541 품질: PR 제목·본문은 이벤트 파일(GITHUB_EVENT_PATH)에서만 읽는 '목적'이며 작성자의 주장이다. API 로 다시 읽지 않고, 결과·코멘트·로그에 본문을 싣지 않는다.
// RPL-541 품질: diff 문맥은 -U10 이 기본이고, 요청이 입력 상한을 넘을 때만 -U3 로 다시 만든다. 맥락 목록(missing_context)이 하나라도 있으면 판정과 무관하게 INCONCLUSIVE(판정 불가)로 기록하며 정상 완료가 아니다.
// - 중앙 실행(pathBlocked 를 준 경우)은 변경 파일 중 하나라도 보호 경로면 API 를 호출하지 않는다(BLOCKED → MANUAL). 라벨 경로는 보호 경로로 막지 않고 개수만 표시한다(RPL-541, Owner 2026-12-31). 비밀값·비공개 자료 검사는 그대로다.
// - 인증은 Workload Identity Federation(WIF)만 쓴다. GitHub OIDC 요청 토큰 → JWT → Anthropic 단기 access token 교환 → Bearer 로 Messages 호출. 장기 API Key 는 읽지도 쓰지도 않는다.
// - 토큰 교환은 모든 가드(보호 경로·모델·입력)를 통과한 뒤에만 한다. 교환 재시도 0회, 토큰은 디스크에 쓰지 않는다.
// - GitHub 요청 토큰, JWT, access token 은 결과·코멘트·stdout 어디에도 싣지 않는다(scrub).
// - 호출은 1회, 재시도 0회. 추론 강도는 output_config.effort 로 요청한다(AI_REVIEW_EFFORT, 미설정·공백이면 medium), 관측 강도는 항상 null(UNKNOWN)이다.
// - 비용 금액은 계산하지 않는다(가격표 검증 불가). 토큰만 기록한다.
// RPL-541 DELTA: 이전 검수 HEAD(--prev)가 새 HEAD의 확실한 조상이고 그 사이 변경이 있을 때만 이번 변경분 patch 만 보낸다. 그 밖은 전체 base...head 다.
// 보호 경로 검사는 항상 PR 전체 파일로 한다. 이전 지적이 닫혔는지는 확인하지 않는다(후속 과제).
// 사용: node scripts/auto-review-ci.mjs --repo <owner/repo> --pr <N> --head <40자 SHA> --base <40자 SHA> [--prev <40자 SHA>] [--out-json <경로>] [--out-md <경로>]
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isProtectedAutoPath, loadAutoReviewPolicy } from "./lib/auto-review.mjs";
import { COVERAGE_ITEMS, MAX_OUTPUT_ALLOWED, STOP_REASONS, buildReviewRequest, clipPurpose, classifyApiFailure, clipText, neutralizeText, parseReviewResponse, sanitizeField } from "./lib/auto-review-request.mjs";
import { readSseMessage } from "./lib/auto-review-stream.mjs";
import { isValidRepo } from "./lib/auto-review-advisory.mjs";

export const API_URL = "https://api.anthropic.com/v1/messages";
export const OAUTH_URL = "https://api.anthropic.com/v1/oauth/token";
export const OIDC_AUDIENCE = "https://api.anthropic.com";
export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
// RPL-541: effort(output_config)는 문서 예제 버전 2026-10-21 에서 확인된 값이다. 이 버전은 temperature/top_p/top_k 를 제거했고 우리는 보내지 않는다.
export const ANTHROPIC_VERSION = "2026-10-21";
// 모델: 코드에 고정하지 않는다. 모델 선택은 비공개 정책과 Environment secrets 의 AI_REVIEW_MODEL 몫이다. 미설정·형식 오류면 호출하지 않는다(NOT_RUN).
export const MODEL_FORMAT = /^claude-[a-z0-9.-]{1,64}$/;
// thinking 이 켜진 모델은 thinking 과 본문을 합쳐 max_tokens 를 쓴다. 1024 면 잘리므로 4096 으로 올린다.
export const MAX_TOKENS = 4096;
// 추론 강도 요청값. 관측값은 응답에서 얻지 못하므로 항상 null(UNKNOWN)이다.
export const EFFORT_DEFAULT = "medium";
// RPL-541 effort: Environment 변수 AI_REVIEW_EFFORT 로 고를 수 있는 값. 그 밖의 값(xhigh·max·대문자·오타)은 호출 없이 NOT_RUN 이다(비용 큰 강도는 CI 경로에서 막는다).
export const EFFORT_ALLOWED = ["low", "medium", "high"];
export const MAX_INPUT_BYTES = 200000;
// RPL-541 품질: diff 문맥 줄 수. 기본 10줄, 입력 상한을 넘을 때만 3줄로 복귀한다.
export const DIFF_CONTEXT_LINES = 10;
export const DIFF_CONTEXT_FALLBACK_LINES = 3;
// PR 목적을 읽지 못한 고정 사유(결과·코멘트에 그대로 쓴다. 이벤트 원문은 싣지 않는다).
export const PURPOSE_REASON = Object.freeze({
  NO_EVENT: "이벤트 파일 없음",
  READ_FAILED: "이벤트 읽기 실패",
  MISMATCH: "이벤트의 PR 번호 또는 head SHA 가 인자와 다름",
  EMPTY: "제목·본문 없음",
});
const FULL_SHA = /^[0-9a-f]{40}$/;
const TIMEOUT_MS = 120000;
// RPL-541 deep output cap: 스트리밍 응답(4096 초과 상한)의 전체 제한. 연결·읽기 전체가 이 안에 끝나야 한다.
export const STREAM_TIMEOUT_MS = 900000;
const ADVISORY_HEADLINE = "ADVISORY — 병합 자격 없음, 독립 검수 영수증 아님";

function defaultGit(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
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
    // RPL-541: 지적 내용(항목 목록과 보이지 않은 지적 수). 문장은 AI가 쓴 글이라 확인되지 않은 내용이다.
    finding_details: null,
    finding_details_omitted: null,
    // RPL-541 DELTA: 검수 범위. kind 는 FULL(PR 전체) 또는 DELTA(이전 검수 HEAD 이후 변경분)다.
    scope: null,
    // RPL-541 품질: 맥락 부족 목록(결과가 나온 뒤 채운다. 맥락이 없으면 빈 배열, 호출 전에 막히면 null), PR 목적 상태(본문 원문은 없다), diff 문맥 줄 수.
    missing_context: null,
    purpose: null,
    diff_context: null,
    model: { requested: null, observed: null },
    effort: { requested: null, observed: null },
    usage: { input_tokens: null, output_tokens: null },
    // RPL-541 deep output cap: 추론 토큰과 최종 답 토큰(출력 - 추론). 추론 토큰을 모르면 둘 다 UNKNOWN 이다.
    reasoning: { thinking_tokens: null, answer_tokens: null },
    // RPL-541 deep output cap: 요청한 출력 상한(설정이 없으면 4096)과 종료 사유(정해진 목록 밖이면 UNKNOWN).
    output_cap: { requested: null },
    stop_reason: null,
    // RPL-541 coverage: 프롬프트 버전, 호출 소요 시간(ms, 호출 전후 시각 차이. 호출이 없었으면 null), 확인 범위(응답 검증을 통과한 뒤에만 채운다).
    prompt_version: null,
    api_duration_ms: null,
    coverage: null,
    cost: "UNKNOWN",
    api_calls: 0,
    exchange_failed: false,
    failure: null,
    ...extra,
  };
}

// 비밀값이 결과에 섞였을 때를 대비한 마지막 방어선. 정상 경로에서는 비밀값을 결과에 넣지 않는다.
function scrub(result, secrets) {
  const list = secrets.filter((s) => typeof s === "string" && s !== "");
  if (list.length === 0) return result;
  let text = JSON.stringify(result);
  for (const s of list) text = text.split(s).join("[REDACTED]");
  return JSON.parse(text);
}

// WIF 토큰 교환. 실패 사유에는 응답 본문·토큰을 넣지 않는다. 재시도 0회(호출은 최대 2회: OIDC 요청 1, 교환 1).
export async function exchangeWifToken({ env, fetchImpl }) {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  let jwt;
  try {
    const u = new URL(requestUrl);
    u.searchParams.set("audience", OIDC_AUDIENCE);
    const res = await fetchImpl(u.toString(), { method: "GET", headers: { authorization: `Bearer ${requestToken}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { ok: false, reason: `GitHub OIDC 토큰 요청 실패(상태 ${res.status})`, secrets: [requestToken] };
    const body = await res.json();
    if (!body || typeof body.value !== "string" || body.value === "") return { ok: false, reason: "GitHub OIDC 토큰 응답 형식 오류", secrets: [requestToken] };
    jwt = body.value;
  } catch {
    return { ok: false, reason: "GitHub OIDC 토큰 요청 네트워크 오류", secrets: [requestToken] };
  }
  const secrets = [requestToken, jwt];
  const payload = {
    grant_type: JWT_BEARER_GRANT,
    assertion: jwt,
    federation_rule_id: env.ANTHROPIC_FEDERATION_RULE_ID,
    organization_id: env.ANTHROPIC_ORGANIZATION_ID,
  };
  if (env.ANTHROPIC_SERVICE_ACCOUNT_ID) payload.service_account_id = env.ANTHROPIC_SERVICE_ACCOUNT_ID;
  if (env.ANTHROPIC_WORKSPACE_ID) payload.workspace_id = env.ANTHROPIC_WORKSPACE_ID;
  try {
    const res = await fetchImpl(OAUTH_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": ANTHROPIC_VERSION },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, reason: `토큰 교환 거절(상태 ${res.status})`, secrets };
    const body = await res.json();
    if (!body || typeof body.access_token !== "string" || body.access_token === "") return { ok: false, reason: "토큰 교환 응답 형식 오류", secrets };
    return { ok: true, token: body.access_token, secrets: [...secrets, body.access_token] };
  } catch {
    return { ok: false, reason: "토큰 교환 네트워크 오류", secrets };
  }
}

const WIF_VARS = ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID"];

// RPL-541 DELTA: 이번 호출이 보낼 검수 범위를 정한다. 확실하지 않으면 전체(FULL)다. 예외를 던지지 않는다.
// (a) 이전 SHA 가 40자 소문자 16진수이고 새 HEAD 와 다름 (b) 로컬 git 에 있음 (c) 이전 HEAD 가 새 HEAD 의 조상
// (d) base 와의 merge-base 가 이전 HEAD·새 HEAD 에서 같음(dev 를 합친 커밋이 섞이면 전체) (e) 이전 HEAD 이후 merge 커밋 없음 (f) 변경 파일이 있음
// RPL-541 MINOR-1: 이전 검수가 기록한 합류점(prevMergeBase)이 지금의 merge-base(base, 새 HEAD)와 같아야 DELTA 다. 기록이 없거나 형식이 틀리면 FULL 이다.
export function decideScope({ prevSha, prevMergeBase, headSha, baseSha, git }) {
  const full = (reason, prev = null) => ({ kind: "FULL", prev_head: prev, reason, paths: null });
  if (prevSha === undefined || prevSha === null || prevSha === "") return full("이전 검수 HEAD 없음");
  if (typeof prevSha !== "string" || !FULL_SHA.test(prevSha)) return full("이전 검수 HEAD 형식 오류");
  if (prevSha === headSha) return full("이전 검수 HEAD 가 새 HEAD 와 같음", prevSha);
  const tryGit = (args) => {
    try {
      return { ok: true, out: git(args) };
    } catch {
      return { ok: false, out: "" };
    }
  };
  if (!tryGit(["cat-file", "-e", `${prevSha}^{commit}`]).ok) return full("이전 HEAD 가 로컬 git 에 없음", prevSha);
  if (!tryGit(["merge-base", "--is-ancestor", prevSha, headSha]).ok) return full("이전 HEAD 가 새 HEAD 의 조상이 아님(rebase·force push 등)", prevSha);
  const mbPrev = tryGit(["merge-base", baseSha, prevSha]);
  const mbHead = tryGit(["merge-base", baseSha, headSha]);
  if (!mbPrev.ok || !mbHead.ok) return full("git 오류로 판정 불가(전체 검수로 전환)", prevSha);
  if (mbPrev.out.trim() === "" || mbPrev.out.trim() !== mbHead.out.trim()) return full("base 와의 합류점이 달라짐(dev 를 합친 커밋 가능성, 전체 검수로 전환)", prevSha);
  if (typeof prevMergeBase !== "string" || !FULL_SHA.test(prevMergeBase)) return full("이전 검수의 합류점이 없거나 형식이 틀림(옛 형식 또는 UNKNOWN, 전체 검수로 전환)", prevSha);
  if (prevMergeBase !== mbHead.out.trim()) return full("base 와 새 HEAD 의 합류점이 이전 검수 때와 달라짐(base 변경·되돌림, 전체 검수로 전환)", prevSha);
  const merges = tryGit(["rev-list", "--merges", "--count", `${prevSha}..${headSha}`]);
  if (!merges.ok) return full("git 오류로 판정 불가(전체 검수로 전환)", prevSha);
  if (merges.out.trim() !== "0") return full("이전 HEAD 이후에 merge 커밋이 있음(전체 검수로 전환)", prevSha);
  const names = tryGit(["diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "-z", `${prevSha}..${headSha}`]);
  if (!names.ok) return full("git 오류로 판정 불가(전체 검수로 전환)", prevSha);
  const paths = names.out.split("\0").filter((s) => s !== "");
  if (paths.length === 0) return full("이전 HEAD 이후 변경 파일 없음(전체 검수로 전환)", prevSha);
  return { kind: "DELTA", prev_head: prevSha, reason: "이전 검수 HEAD 이후 변경분만 검수", paths };
}

// 변경 파일 목록(경로만). --no-ext-diff·--no-textconv: 외부 diff 드라이버·textconv 가 실행되지 않게 한다(PR 쪽 속성이 코드를 실행하지 못하게).
const gitNames = (git, range) => git(["diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "-z", range]).split("\0").filter((s) => s !== "");
// RPL-541 품질: 문맥 줄 수는 -U 로 명시한다(기본 10). 호출자가 3을 넘기면 복귀 경로다.
const gitPatches = (git, range, paths, lines = DIFF_CONTEXT_LINES) => paths.map((path) => ({ path, patch: git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", `-U${lines}`, range, "--", path]) }));

// RPL-541 품질: PR 목적. 이벤트 파일의 PR 번호·head SHA 가 인자와 같을 때만 쓴다. 본문 원문은 반환 값에 넣지 않고, 목적 텍스트(잘린 값)만 요청 조립에 넘긴다.
export function readPrPurpose({ env = {}, pr, headSha, readFile = readFileSync }) {
  const fail = (reason) => ({ status: "전달 안 함", reason, text: null, status_detail: null });
  const path = env.GITHUB_EVENT_PATH;
  if (typeof path !== "string" || path.trim() === "") return fail(PURPOSE_REASON.NO_EVENT);
  let event;
  try {
    event = JSON.parse(readFile(path, "utf8"));
  } catch {
    return fail(PURPOSE_REASON.READ_FAILED);
  }
  const p = event && typeof event === "object" ? event.pull_request : null;
  if (!p || typeof p !== "object" || p.number !== pr || !p.head || typeof p.head !== "object" || p.head.sha !== headSha) return fail(PURPOSE_REASON.MISMATCH);
  if (typeof p.title !== "string" || (p.body !== null && p.body !== undefined && typeof p.body !== "string")) return fail(PURPOSE_REASON.READ_FAILED);
  const clipped = clipPurpose({ title: p.title, body: p.body ?? "" });
  if (clipped.title === "" && clipped.body === "") return fail(PURPOSE_REASON.EMPTY);
  return { status: "전달", reason: null, text: clipped, status_detail: { truncated: clipped.truncated, bytes: clipped.bytes } };
}

// RPL-541 MINOR-1: 이번 실행의 합류점(base 와 새 HEAD 의 merge-base). 구하지 못하면 null(UNKNOWN)이고 다음 실행의 기준점이 되지 않는다.
function headMergeBase(git, baseSha, headSha) {
  try {
    const out = String(git(["merge-base", baseSha, headSha])).trim();
    return FULL_SHA.test(out) ? out : null;
  } catch {
    return null;
  }
}

// RPL-541 중앙 실행(auto-review-central.mjs): pathBlocked 를 주면 그 판정으로 막는다. 주지 않으면(라벨 경로) 막지 않고 보호 경로 개수만 protected_files 에 적는다.
// beforeCall 을 주면 WIF 토큰 교환 직전에 한 번 await 한다. ok !== true 면 호출 0회로 BLOCKED 가 된다.
export async function runAutoReviewCi({ repo, pr, headSha, baseSha, prevSha, prevMergeBase, env = {}, fetchImpl, git = defaultGit, policy, readFile = readFileSync, pathBlocked, beforeCall, clock = () => Date.now() } = {}) {
  let secrets = [];
  // RPL-541 coverage: 호출 소요 시간. 유료 호출이 실제로 시작된 뒤에만 값이 생긴다(그 전 결과는 null).
  let apiMs = null;
  const ctx = {
    repo: isValidRepo(repo) ? repo : null,
    pr: Number.isInteger(pr) && pr > 0 ? pr : null,
    head_sha: FULL_SHA.test(headSha ?? "") ? headSha : null,
    // RPL-541 NOTE: 범위 판정 전에 막힌 결과는 PR 전체를 검수한 것이 아니므로 "검수하지 않음"으로 적는다.
    scope: { kind: "NONE", prev_head: null, reason: "검수 범위 판정 전", merge_base: null },
  };
  // RPL-541 실패 장부 후속: 유료 호출(api_calls 1) 없이 끝난 결과는 범위를 검수한 것으로 적지 않는다(NONE).
  const out = (extra) => {
    const merged = { ...ctx, api_duration_ms: apiMs, ...extra };
    // 라벨 경로만 보호 경로 개수를 낸다(중앙 결과 JSON 은 그대로 둔다). 정책을 못 읽었으면 null(UNKNOWN).
    if (!pathBlocked) merged.protected_files = ctx.protected_files ?? null;
    if ((extra.api_calls ?? 0) !== 1) merged.scope = { kind: "NONE", prev_head: null, reason: "유료 호출 전에 막힘", merge_base: ctx.scope.merge_base };
    return scrub(base(merged), secrets);
  };

  if (!ctx.repo || !ctx.pr || !ctx.head_sha || !FULL_SHA.test(baseSha ?? "")) {
    return out({ status: "BLOCKED", reason: "입력 확인 불가(저장소·PR 번호·고정 HEAD·base SHA 형식 오류)" });
  }
  const mergeBase = headMergeBase(git, baseSha, headSha);
  ctx.scope = { ...ctx.scope, merge_base: mergeBase };

  let fullNames;
  try {
    fullNames = gitNames(git, `${baseSha}...${headSha}`);
  } catch {
    return out({ status: "BLOCKED", reason: "git 으로 변경 파일·patch 를 얻지 못함(판정 불가)" });
  }
  if (fullNames.length === 0) return out({ status: "BLOCKED", reason: "변경 파일 확인 불가" });

  // 보호 경로 검사는 Delta 여도 항상 PR 전체 파일 기준이다. 중앙 실행만 pathBlocked 로 막는다.
  if (pathBlocked) {
    const prot = fullNames.filter((p) => pathBlocked(p));
    if (prot.length > 0) {
      return out({ status: "BLOCKED", reason: `보호 경로 포함(AUTO 불가, MANUAL): ${prot.slice(0, 3).join(", ")}` });
    }
  } else {
    // 라벨 경로: 보호 경로 개수만 센다(PR 전체 파일 기준, 차단하지 않음). 정책을 못 읽으면 UNKNOWN(null).
    const pol = policy === undefined ? loadAutoReviewPolicy() : policy;
    ctx.protected_files = pol && typeof pol === "object" && !Array.isArray(pol) ? fullNames.filter((p) => isProtectedAutoPath(p, pol)).length : null;
  }

  // PR 목적(작성자 주장). 목적을 못 읽으면 목적 없이 진행하고 사유를 남긴다.
  const purposeRead = readPrPurpose({ env, pr: ctx.pr, headSha, readFile });
  ctx.purpose = purposeRead.status === "전달"
    ? { status: "전달", reason: null, truncated: purposeRead.status_detail.truncated, bytes: purposeRead.status_detail.bytes }
    : { status: "전달 안 함", reason: purposeRead.reason, truncated: false, bytes: 0 };

  // 검수 범위. DELTA 의 git 이 실패하면 BLOCKED 가 아니라 전체 검수로 돌아간다.
  const decided = decideScope({ prevSha, prevMergeBase, headSha, baseSha, git });
  ctx.scope = { kind: decided.kind, prev_head: decided.prev_head, reason: decided.reason, merge_base: mergeBase };
  let useDelta = decided.kind === "DELTA";
  // 고정 HEAD 의 patch 를 문맥 n줄로 모은다. 실패는 {ok:false}로 돌려 BLOCKED 로 끝낸다(예외를 밖으로 던지지 않는다).
  const loadPatches = (n) => {
    if (useDelta) {
      try {
        return { ok: true, files: gitPatches(git, `${prevSha}..${headSha}`, decided.paths, n) };
      } catch {
        useDelta = false;
        ctx.scope = { kind: "FULL", prev_head: decided.prev_head, reason: "git 오류로 이전 HEAD 이후 변경분을 얻지 못해 전체 검수로 전환", merge_base: mergeBase };
      }
    }
    let all;
    try {
      all = gitPatches(git, `${baseSha}...${headSha}`, fullNames, n);
    } catch {
      return { ok: false, reason: "git 으로 변경 파일·patch 를 얻지 못함(판정 불가)" };
    }
    return all.length === 0 ? { ok: false, reason: "변경 파일 확인 불가" } : { ok: true, files: all };
  };
  const first = loadPatches(DIFF_CONTEXT_LINES);
  if (!first.ok) return out({ status: "BLOCKED", reason: first.reason });
  const files = first.files;

  const model = typeof env.AI_REVIEW_MODEL === "string" ? env.AI_REVIEW_MODEL.trim() : "";
  if (!MODEL_FORMAT.test(model)) return out({ status: "NOT_RUN", reason: "모델 미설정(AI_REVIEW_MODEL)" });
  ctx.model = { requested: model, observed: null };

  // RPL-541 effort: 변수가 없거나 공백이면 medium, 허용 값(low·medium·high)만 쓴다. 그 밖의 값은 호출 0회로 막고 입력 원문은 싣지 않는다.
  const effortRaw = typeof env.AI_REVIEW_EFFORT === "string" ? env.AI_REVIEW_EFFORT.trim() : "";
  const effort = effortRaw === "" ? EFFORT_DEFAULT : effortRaw;
  if (!EFFORT_ALLOWED.includes(effort)) return out({ status: "NOT_RUN", reason: "추론 강도 설정 오류(AI_REVIEW_EFFORT)" });
  ctx.effort = { requested: effort, observed: null };
  // RPL-541 deep output cap: 출력 상한(AI_REVIEW_MAX_TOKENS). 비어 있으면 4096, 허용 값(4096·16000·32000) 밖이면 호출 0회로 NOT_RUN 이다(조용히 바꾸지 않는다).
  const maxRaw = typeof env.AI_REVIEW_MAX_TOKENS === "string" ? env.AI_REVIEW_MAX_TOKENS.trim() : "";
  const maxOutput = maxRaw === "" ? String(MAX_TOKENS) : maxRaw;
  if (!MAX_OUTPUT_ALLOWED.includes(maxOutput)) return out({ status: "NOT_RUN", reason: "출력 상한 설정 오류(AI_REVIEW_MAX_TOKENS)" });
  const maxOutputTokens = Number(maxOutput);
  // 4096 을 넘는 상한은 스트리밍으로 받는다(긴 비스트리밍 응답은 머리글 대기 시간 제한에 걸린다). 4096 은 이전 방식 그대로다.
  const streamed = maxOutputTokens > MAX_TOKENS;
  ctx.output_cap = { requested: maxOutputTokens };
  const scopeOf = () => (ctx.scope.kind === "DELTA" ? { kind: "DELTA", prevHead: ctx.scope.prev_head } : null);
  const purposeArg = purposeRead.status === "전달" ? purposeRead.text : null;
  const requestFor = (patchFiles) => buildReviewRequest({ pr: ctx.pr, headSha, files: patchFiles, model, effort, maxInputBytes: MAX_INPUT_BYTES, maxTokens: maxOutputTokens, scope: scopeOf(), purpose: purposeArg, stream: streamed });
  let built = requestFor(files);
  if (!built.blocked) ctx.diff_context = { lines: DIFF_CONTEXT_LINES, fallback: false };
  // 입력 상한(명시 필드 overLimit)을 넘었을 때만 문맥을 3줄로 줄여 한 번 더 만든다. 그래도 넘으면 BLOCKED, 호출 0회.
  if (built.blocked && built.overLimit) {
    const second = loadPatches(DIFF_CONTEXT_FALLBACK_LINES);
    if (!second.ok) return out({ status: "BLOCKED", reason: `3줄 복귀 실패(${second.reason})`, diff_context: { lines: null, fallback: true, failed: true } });
    built = requestFor(second.files);
    ctx.diff_context = built.blocked ? { lines: null, fallback: true, exhausted: true } : { lines: DIFF_CONTEXT_FALLBACK_LINES, fallback: true };
  }
  if (built.blocked) return out({ status: "BLOCKED", reason: built.reason });
  ctx.prompt_version = built.meta.promptVersion;

  const missing = WIF_VARS.filter((k) => typeof env[k] !== "string" || env[k].trim() === "");
  if (missing.length > 0) return out({ status: "NOT_RUN", reason: `WIF 설정 없음(${missing.join(", ")})` });
  secrets = [env.ACTIONS_ID_TOKEN_REQUEST_TOKEN];

  // 호출 직전 확인(중앙 실행: PR HEAD 재확인). 실패하면 교환·호출 0회다.
  if (beforeCall) {
    const pre = await beforeCall();
    if (!pre || pre.ok !== true) return out({ status: "BLOCKED", reason: pre?.reason ?? "호출 직전 확인 실패" });
  }
  // 토큰 교환은 가드를 모두 통과한 뒤에만 한다. 실패하면 Messages 호출 0회, NOT_RUN, 프로세스는 실패 종료.
  const ex = await exchangeWifToken({ env, fetchImpl });
  secrets = ex.secrets;
  if (!ex.ok) return out({ status: "NOT_RUN", reason: `WIF 인증 실패: ${ex.reason}`, exchange_failed: true });

  let res;
  const callStart = clock();
  try {
    res = await fetchImpl(API_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${ex.token}`, "anthropic-version": ANTHROPIC_VERSION, "content-type": "application/json" },
      body: JSON.stringify(built.request),
      signal: AbortSignal.timeout(streamed ? STREAM_TIMEOUT_MS : TIMEOUT_MS),
    });
  } catch {
    apiMs = Math.max(0, clock() - callStart);
    // 오류 원문은 싣지 않는다.
    return out({ status: "ERROR", reason: "네트워크 오류", api_calls: 1, failure: classifyApiFailure({ networkError: true }) });
  }

  // 스트리밍이면 SSE 를 끝까지 읽어 비스트리밍 응답과 같은 모양으로 모은다. HTTP 오류는 JSON 본문이라 그대로 읽는다.
  let payload = null;
  let streamFailure = null;
  if (res.ok === true && streamed) {
    const got = await readSseMessage(res.body);
    if (got.ok) payload = got.message;
    else streamFailure = got;
  } else {
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
  }
  // API 소요 시간은 응답 머리글이 아니라 본문을 끝까지 읽은 뒤까지로 잰다.
  apiMs = Math.max(0, clock() - callStart);
  const intOrNull = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
  // 토큰 수는 예외가 나도 얻을 수 있는 만큼 읽는다(호출은 이미 1회 끝났다).
  const readUsage = (p) => {
    try {
      return { input_tokens: intOrNull(p?.usage?.input_tokens), output_tokens: intOrNull(p?.usage?.output_tokens) };
    } catch {
      return { input_tokens: null, output_tokens: null };
    }
  };
  // RPL-541 deep output cap: 추론 토큰은 usage.output_tokens_details.thinking_tokens 가 있을 때만 안다. 최종 답 토큰은 출력에서 추론을 뺀 값이고, 추론을 모르면 UNKNOWN 이다.
  const readReasoning = (p) => {
    try {
      const output = intOrNull(p?.usage?.output_tokens);
      const thinking = intOrNull(p?.usage?.output_tokens_details?.thinking_tokens);
      const answer = thinking !== null && output !== null && output >= thinking ? output - thinking : null;
      return { thinking_tokens: thinking, answer_tokens: answer };
    } catch {
      return { thinking_tokens: null, answer_tokens: null };
    }
  };
  // 종료 사유는 정해진 목록 값만 그대로 쓰고, 그 밖이거나 없으면 null(UNKNOWN)이다.
  const stopOf = (p) => (STOP_REASONS.includes(p?.stop_reason) ? p.stop_reason : null);
  // RPL-541 R1: 응답을 받은 뒤의 처리(검증·정리·결과 만들기)가 어떤 예외를 내도 호출 1회, 마커, 토큰 수를 남긴다.
  // 예외 원문은 결과·코멘트에 싣지 않는다(고정 사유만).
  try {
    if (streamFailure) {
      // 스트림이 중간에 끊겼다. 부분 답은 판정에 쓰지 않고, 받은 토큰과 종료 사유만 남긴다. 재호출은 없다.
      return out({ status: "ERROR", reason: `응답이 중간에 끊김(검수 미완료, 요금이 발생했을 수 있음): ${streamFailure.kind}`, api_calls: 1, usage: readUsage(streamFailure.partial), reasoning: readReasoning(streamFailure.partial), stop_reason: stopOf(streamFailure.partial), model: { requested: model, observed: typeof streamFailure.partial.model === "string" ? streamFailure.partial.model : null } });
    }
    if (!res.ok) {
      const message = typeof payload?.error?.message === "string" ? payload.error.message : "";
      return out({ status: "ERROR", reason: `API 오류 상태 ${res.status}`, api_calls: 1, failure: classifyApiFailure({ status: res.status, message }) });
    }

    const parsed = parseReviewResponse(payload, built.meta.changedPaths);
    const usage = readUsage(payload);
    if (parsed.status !== "OK") {
      return out({ status: "ERROR", reason: `응답 검증 실패: ${parsed.reason}`, api_calls: 1, usage, reasoning: readReasoning(payload), stop_reason: stopOf(payload), model: { requested: model, observed: parsed.model } });
    }
    const c = parsed.counts;
    // RPL-541 품질: 맥락 목록이나 미확인 항목(NOT_CHECKED)이 하나라도 있으면 판정과 무관하게 INCONCLUSIVE 다. 못 본 부분이 있는 HEAD 가 DELTA 기준점이 되지 않게 하고, 지적과 verdict 는 그대로 보인다.
    const hasMissing = parsed.missingContext.length > 0;
    const hasNotChecked = parsed.coverage.not_checked > 0;
    const incomplete = hasMissing || hasNotChecked;
    // 사유는 verdict 가 아니라 확정 결함(blocker+major) 유무로 고른다.
    const confirmedDefects = parsed.counts.blocker + parsed.counts.major > 0;
    const inconclusiveReason = hasMissing
      ? (!confirmedDefects
        ? "맥락 부족으로 판정 불가, 로컬 독립 검수 필요"
        : "확정 지적은 있으나 일부 맥락 부족, 로컬 독립 검수 필요")
      : (confirmedDefects
        ? "확정 지적은 있으나 일부 항목 미확인, 로컬 독립 검수 필요"
        : "미확인 항목이 있어 판정 불가, 로컬 독립 검수 필요");
    return out({
      status: incomplete ? "INCONCLUSIVE" : "COMPLETED",
      reason: incomplete ? inconclusiveReason : parsed.reason,
      api_calls: 1,
      verdict: parsed.verdict,
      findings: c,
      findings_count: c.blocker + c.major + c.minor,
      finding_details: parsed.findings,
      finding_details_omitted: parsed.findingsOmitted,
      missing_context: parsed.missingContext,
      coverage: parsed.coverage,
      // scope 는 ctx 에서 이미 들어가 있다(out 이 ctx 를 합친다).
      // 관측 모델은 응답 model 필드만, 관측 강도는 항상 null(UNKNOWN).
      model: { requested: model, observed: parsed.model },
      effort: { requested: effort, observed: parsed.effortObserved },
      usage,
      reasoning: readReasoning(payload),
      stop_reason: stopOf(payload),
    });
  } catch {
    return out({ status: "ERROR", reason: "응답 처리 중 예외(원문은 기록하지 않음)", api_calls: 1, usage: readUsage(payload), reasoning: readReasoning(payload), stop_reason: stopOf(payload), model: { requested: model, observed: null } });
  }
}

// ERROR 와 WIF 교환 실패만 종료 코드 1(코멘트 step 은 if: always() 라 그래도 실행된다). 교환 실패는 NOT_RUN 이어도 초록으로 숨기지 않는다.
// 설정 없음·모델 미설정·가드 차단은 정상 종료다.
export const exitCodeFor = (result) => (result?.status === "ERROR" || result?.exchange_failed === true ? 1 : 0);

const show = (v) => (v === null || v === undefined ? "UNKNOWN" : String(v));
// 모델 글·파일 경로에서 온 값은 무력화 후 인라인 코드(백틱 한 쌍) 안에만 싣는다. 코드 안에서는 링크·이미지·이슈 번호가 되지 않는다.
// 값이 없으면 UNKNOWN이고 백틱을 붙이지 않는다. max 는 코드 포인트 기준 상한이다.
const codeText = (v, max) => {
  const text = v === null || v === undefined ? "" : clipText(neutralizeText(String(v)), max);
  return text === "" ? "UNKNOWN" : `\`${text}\``;
};

// 지적 내용 부분. 지적도 표시할 누락 수도 없으면 아무것도 넣지 않는다.
function renderFindings(r) {
  const details = Array.isArray(r.finding_details) ? r.finding_details : [];
  const omitted = Number.isInteger(r.finding_details_omitted) ? r.finding_details_omitted : 0;
  if (details.length === 0 && omitted === 0) return [];
  const lines = ["", "### 지적 내용 (AI가 쓴 글이며 확인되지 않음)"];
  details.forEach((f, i) => {
    const file = sanitizeField(f.file, 200);
    const where = Number.isInteger(f.line) ? `\`${file}:${f.line}\`` : `\`${file}\` (줄 미상)`;
    lines.push(`${i + 1}. **${show(f.severity)}** ${where}`);
    lines.push(`   - 문제: \`${sanitizeField(f.problem, 200)}\``);
    lines.push(`   - 고칠 방법: \`${sanitizeField(f.fix, 200)}\``);
  });
  if (omitted > 0) lines.push(`- 표시하지 못한 지적: ${omitted}건`);
  return lines;
}

// RPL-541 DELTA: 검수 범위 한 줄. 줄 머리는 "- 검수 범위: " 이라 중복 확인("- 상태: NOT_RUN")·완료 검색("- 상태: COMPLETED")과 섞이지 않는다.
// DELTA 는 이전 지적이 닫혔는지 확인하지 못했다는 점과 PR 전체 통과가 아니라는 점을 적는다(후속 과제).
// 실패(ERROR) 결과의 FULL·DELTA 는 검수 결과가 없으므로 "요청한 범위"로만 적는다(검수된 범위처럼 읽히지 않게).
function scopeLine(r) {
  const s = r.scope;
  if (r.status === "ERROR" && (s?.kind === "DELTA" || s?.kind === "FULL")) {
    const what = s.kind === "DELTA"
      ? `이번 변경분만 요청(이전 검수 HEAD ${show(s.prev_head)} → 새 HEAD ${show(r.head_sha)})`
      : "PR 전체(base...head) 요청";
    return `- 검수 범위: 요청한 범위(검수 결과 없음) — ${what}. 검수되지 않았다.`;
  }
  if (s?.kind === "DELTA") {
    return `- 검수 범위: 이번 변경분만 (이전 검수 HEAD ${show(s.prev_head)} → 새 HEAD ${show(r.head_sha)}). 이전 지적이 닫혔는지는 확인하지 못했다. PR 전체 통과가 아니다.`;
  }
  if (s?.kind === "FULL") return `- 검수 범위: PR 전체(base...head)${s.reason ? ` — 사유: ${codeText(s.reason, 200)}` : ""}`;
  if (s?.kind === "NONE") return "- 검수 범위: 검수하지 않음(유료 호출 전에 막힘)";
  return "- 검수 범위: UNKNOWN";
}

// RPL-541 Owner 2026-12-31: 라벨 경로의 보호 경로 개수 줄. 값이 없으면 UNKNOWN 이고 차단 사유가 아니다. 중앙 결과(키 없음)에는 넣지 않는다.
function protectedLine(r) {
  if (!Object.hasOwn(r, "protected_files")) return [];
  const n = r.protected_files;
  return [`- 보호 경로 파일: ${Number.isInteger(n) ? `${n}개` : "UNKNOWN"}. 이 결과는 참고 의견이며 필수 독립 검수와 Owner 확인을 대체하지 않음`];
}

// RPL-541 MINOR-1: 다음 실행이 기준점으로 읽는 합류점 줄. 값은 git 이 낸 전체 SHA 또는 UNKNOWN 이다(모델 글이 들어가지 않는다).
function mergeBaseLine(r) {
  const mb = r.scope?.merge_base;
  return `- 합류점: ${typeof mb === "string" && FULL_SHA.test(mb) ? mb : "UNKNOWN"}`;
}

// RPL-541 실패 장부 후속: 실패 분류 줄. 값은 classifyApiFailure 의 고정 목록뿐이고 오류 원문은 넣지 않는다.
// 실패 장부 기록(auto-review-failure-ingest.mjs)이 이 줄만 읽는다. 목록 밖이거나 짝이 안 맞으면 줄을 만들지 않는다(UNKNOWN).
export const FAILURE_LINE_PREFIX = "- 실패 분류: ";
const FAILURE_KINDS = { code: ["REQUEST_DEFECT", "UNCLASSIFIED"], environment: ["API_OR_USAGE", "API_ACCESS"] };
const FAILURE_KEY_PATTERN = /^auto-review:(?:request:(?:[0-9]{3}|unclassified)|api:(?:[0-9]{3}|network))$/;
const FAILURE_LINE_PATTERN = /^- 실패 분류: (code|environment) \/ ([A-Z_]+) \/ (\S+)$/;

export function parseFailureLine(line) {
  const m = FAILURE_LINE_PATTERN.exec(String(line ?? ""));
  if (!m) return null;
  const [, failureClass, kind, invariantKey] = m;
  if (!FAILURE_KINDS[failureClass]?.includes(kind) || !FAILURE_KEY_PATTERN.test(invariantKey)) return null;
  return { failureClass, kind, invariantKey };
}

function failureLineOf(r) {
  if (r.status !== "ERROR" || !r.failure) return [];
  const line = `${FAILURE_LINE_PREFIX}${r.failure.failureClass} / ${r.failure.kind} / ${r.failure.invariantKey}`;
  return parseFailureLine(line) ? [line] : [];
}

// RPL-541 품질: diff 문맥 줄 수 한 줄. 문맥 줄 수는 AI 가 쓴 값이 아니라 CI 가 정한 값이다.
function diffContextLine(r) {
  const d = r.diff_context;
  if (!d) return "- diff 문맥: UNKNOWN(요청을 만들지 못함)";
  if (d.exhausted === true) return "- diff 문맥: 10줄·3줄 모두 입력 상한 초과(요청을 만들지 않음, 호출 0회)";
  if (d.failed === true) return "- diff 문맥: 3줄 복귀 실패(git 오류, 요청을 만들지 않음, 호출 0회)";
  if (!Number.isInteger(d.lines)) return "- diff 문맥: UNKNOWN";
  return d.fallback ? `- diff 문맥: ${d.lines}줄 (입력 상한 초과로 10줄에서 복귀)` : `- diff 문맥: ${d.lines}줄`;
}

// RPL-541 품질: PR 목적 한 줄. 본문 원문은 싣지 않고 전달 여부와 잘림만 적는다.
function purposeLine(r) {
  const p = r.purpose;
  if (!p) return "- PR 목적: 전달 안 함(검수 전 막힘)";
  if (p.status === "전달") return `- PR 목적: 전달(작성자 주장, 검증되지 않음${p.truncated ? ", 4,096바이트 상한으로 잘림" : ""})`;
  return `- PR 목적: 전달 안 함(${sanitizeField(p.reason ?? "UNKNOWN", 100)})`;
}

// RPL-541 품질: 맥락 부족 목록. INCONCLUSIVE 결과에서만 채워진다.
function renderMissingContext(r) {
  const list = Array.isArray(r.missing_context) ? r.missing_context : [];
  if (list.length === 0) return [];
  return ["", "### 필요한 맥락 (AI가 쓴 글이며 확인되지 않음)", ...list.map((x, i) => `${i + 1}. \`${sanitizeField(x, 200)}\``)];
}

// RPL-541 coverage: 확인 범위 줄과 미확인 항목 목록. 검수가 끝난 결과(COMPLETED·INCONCLUSIVE)만 개수를 쓰고, 나머지는 검수되지 않았다고 적는다.
// 이 값은 AI 가 스스로 적은 보고이며, 실제로 봤다는 증명이 아니라는 문구를 붙인다.
function coverageLines(r) {
  const c = r.coverage;
  if (!(r.status === "COMPLETED" || r.status === "INCONCLUSIVE") || !c || !Array.isArray(c.items)) return ["- 확인 범위: 없음(검수되지 않음)"];
  const total = COVERAGE_ITEMS.length;
  const lines = [`- 확인 범위: ${total}개 중 확인 ${c.checked}, 해당 없음 ${c.not_applicable}, 미확인 ${c.not_checked} (AI 자기 보고이며 실제로 봤다는 증명이 아니다)`];
  for (const i of c.items.filter((x) => x.status === "NOT_CHECKED")) {
    const label = COVERAGE_ITEMS.find((x) => x.id === i.item)?.label ?? i.item;
    lines.push(`  - 미확인 ${sanitizeField(label, 60)}: ${codeText(i.note, 120)}`);
  }
  return lines;
}

// RPL-541 coverage: API 소요 시간. 호출이 없었으면 UNKNOWN(null)이다.
const durationText = (ms) => (Number.isInteger(ms) && ms >= 0 ? `${ms} ms` : "UNKNOWN");

export function renderComment(r) {
  return [
    // 숨은 마커: 워크플로가 같은 HEAD 의 재호출을 막는 데 쓴다.
    `<!-- auto-review-advisory head=${show(r.head_sha)} -->`,
    ADVISORY_HEADLINE,
    "",
    `- 상태: ${r.status}${r.reason ? ` (${codeText(r.reason, 500)})` : ""}`,
    ...failureLineOf(r),
    `- HEAD SHA: ${show(r.head_sha)}`,
    scopeLine(r),
    diffContextLine(r),
    mergeBaseLine(r),
    purposeLine(r),
    ...protectedLine(r),
    `- verdict: ${show(r.verdict)}`,
    `- findings 수: ${show(r.findings_count)}${r.findings ? ` (blocker ${r.findings.blocker}, major ${r.findings.major}, minor ${r.findings.minor})` : ""}`,
    ...coverageLines(r),
    `- 요청 모델: ${codeText(r.model?.requested, 100)}`,
    `- 관측 모델: ${codeText(r.model?.observed, 100)}`,
    `- 토큰: 입력 ${show(r.usage?.input_tokens)} / 출력 ${show(r.usage?.output_tokens)}`,
    `- 출력 상한: 요청 ${show(r.output_cap?.requested)}`,
    `- 종료 사유: ${show(r.stop_reason)}`,
    `- 추론 토큰: ${show(r.reasoning?.thinking_tokens)}`,
    `- 최종 답 토큰: ${show(r.reasoning?.answer_tokens)}`,
    `- 추론 강도: 요청 ${show(r.effort?.requested)} / 실제 ${show(r.effort?.observed)}`,
    `- 프롬프트 버전: ${show(r.prompt_version)}`,
    `- API 소요 시간: ${durationText(r.api_duration_ms)}`,
    "- 비용: UNKNOWN(토큰 수로 계산)",
    ...renderMissingContext(r),
    ...renderFindings(r),
    "",
  ].join("\n");
}

function parseArgs(argv) {
  const allowed = new Set(["--repo", "--pr", "--head", "--base", "--prev", "--prev-merge-base", "--out-json", "--out-md"]);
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
    prevSha: a.prev,
    prevMergeBase: a["prev-merge-base"],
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
