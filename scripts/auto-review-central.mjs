#!/usr/bin/env node
// RPL-541 중앙 실행: oh-my-ai 의 workflow_dispatch 가 다른 저장소(Platform) PR 1건을 참고 AI 검수한다.
// 원칙:
// - 판정은 scripts/lib/auto-review-central.mjs(순수 함수)가 한다. 이 파일은 GitHub 공개 조회와 git 객체 가져오기만 맡는다.
// - 대상 저장소는 체크아웃하지 않는다. 임시 디렉터리에 git 객체만 가져와 diff 입력으로만 쓴다(훅·서브모듈·외부 diff 없음).
// - 검수 스크립트와 키를 쓰는 코드는 모두 oh-my-ai 의 신뢰된 기본 브랜치에서 온다(워크플로가 dev 에서만 돈다).
// - 호출 1회·재시도 0회·입력·출력 상한은 auto-review-ci.mjs 의 runAutoReviewCi 가 그대로 지킨다.
// - 결과는 대상 저장소에 쓰지 않는다. 실행 요약(GITHUB_STEP_SUMMARY)과 out 파일에만 쓴다.
// 사용(워크플로): env REPO·PR·HEAD·DEPTH 와 GITHUB_TOKEN(읽기 전용 조회용). 토큰·요청 본문은 결과에 싣지 않는다.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { exitCodeFor, renderComment, runAutoReviewCi } from "./auto-review-ci.mjs";
import { CENTRAL_REPOS, centralBaselineCandidates, centralBaselineLine, centralDedupeKey, centralHeadKey, decideCentralRun, findCentralBaseline, isCentralBlockedPath, judgeCentralFacts, judgeCentralPaths, parseCentralInput } from "./lib/auto-review-central.mjs";
import { PROMPT_VERSION } from "./lib/auto-review-request.mjs";

const API = "https://api.github.com";
const CENTRAL_WORKFLOW_FILE = "auto-review-central.yml";
const FILE_LIST_CAP = 3000; // GitHub 파일 목록 API 상한. 이 값에 닿으면 전체를 봤다고 볼 수 없어 판정 불가다.
const ENV_PREFIXES = /^(ANTHROPIC_|AI_REVIEW_|ACTIONS_ID_)/;

// 결과 객체. 입력 값은 형식 검사를 통과한 것만 싣는다(형식이 틀리면 null).
const resultWith = (status, input, reasons, tail) => ({
  status,
  reason: `${reasons.join("; ")}${tail}`,
  repo: input?.repo ?? null,
  pr: input?.pr ?? null,
  head_sha: input?.head ?? null,
  api_calls: 0,
  scope: { kind: "NONE", prev_head: null, reason: "유료 호출 전에 막힘", merge_base: null },
});
const blockedResult = (input, reasons) => resultWith("BLOCKED", input, reasons, " → 로컬 독립 검수 사용(호출 0회)");
// 형식이 맞는 값만 결과에 싣는다.
const checkedView = (repo, pr, head) => ({
  repo: CENTRAL_REPOS.includes(repo) ? repo : null,
  pr: /^[1-9][0-9]{0,8}$/.test(String(pr ?? "")) ? Number(pr) : null,
  head: typeof head === "string" && /^[0-9a-f]{40}$/.test(head) ? head : null,
});

// GitHub 읽기 전용 조회. 실패는 예외로 돌려 호출자가 판정 불가로 막게 한다. 응답 본문·토큰은 오류에 싣지 않는다.
async function ghGet(fetchImpl, path, token) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "auto-review-central" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetchImpl(`${API}/${path}`, { method: "GET", headers });
  if (!res || !res.ok) throw new Error(`GitHub 조회 실패(상태 ${res?.status ?? "없음"})`);
  return res.json();
}

export async function readFacts({ fetchImpl, token, repo, pr }) {
  const pull = await ghGet(fetchImpl, `repos/${repo}/pulls/${pr}`, token);
  const info = await ghGet(fetchImpl, `repos/${repo}`, token);
  return {
    state: pull.state,
    merged: pull.merged === true,
    baseRef: pull.base?.ref,
    baseSha: pull.base?.sha,
    headSha: pull.head?.sha,
    fork: pull.head?.repo?.full_name !== repo,
    visibility: info.visibility === "public" ? "public" : (info.visibility ?? "unknown"),
    title: typeof pull.title === "string" ? pull.title : "",
    body: typeof pull.body === "string" ? pull.body : "",
  };
}

// 변경 파일 목록(새 이름·이전 이름 모두). 상한에 닿거나 실패하면 null(판정 불가).
export async function readChangedFiles({ fetchImpl, token, repo, pr }) {
  const names = [];
  for (let page = 1; page <= 30; page += 1) {
    const rows = await ghGet(fetchImpl, `repos/${repo}/pulls/${pr}/files?per_page=100&page=${page}`, token);
    if (!Array.isArray(rows)) return null;
    for (const f of rows) {
      if (typeof f?.filename === "string") names.push(f.filename);
      if (typeof f?.previous_filename === "string") names.push(f.previous_filename);
    }
    if (names.length >= FILE_LIST_CAP) return null;
    if (rows.length < 100) return names;
  }
  return null;
}

// RPL-541 B: 이 워크플로의 실행 목록을 total_count 까지 전부 읽는다. 하나라도 확인하지 못하면 null(판정 불가, 호출 0회).
// - total_count 가 없거나 1000 을 넘거나 조회 중 바뀌면 null. 모은 수가 total_count 와 다르면 null.
// - 현재 실행 자신이 목록에 없으면 null. 실행 ID 가 중복이면 null.
// - 같은 저장소·PR·HEAD 를 가진 이전 실행(깊이 무관, 현재보다 작은 실행 번호)이 있으면 그 ID 목록을 돌려준다(호출 금지 사유).
// - central: 로 시작하지 않는 실행 이름은 null 로 막는다. central: 로 시작하고 형식이 틀린 이름은 건너뛴다(위 주석 참고).
export const RUN_TITLE_RE = /^central:([^#\s]+\/[^#\s]+)#([1-9][0-9]{0,8})@([0-9a-f]{40}):(light|deep)$/;
const RUN_PAGE_MAX = 10;
// 실행 목록 전체(검증 통과본)를 읽는다. 실패·불일치·현재 실행 누락이면 null. readPriorRuns 와 기준점 조회가 같은 목록을 쓴다.
export async function readRunList({ fetchImpl, token, oma, currentRunId }) {
  const cur = Number(currentRunId);
  if (!Number.isSafeInteger(cur) || cur <= 0) return null;
  const all = [];
  let total = null;
  for (let page = 1; page <= RUN_PAGE_MAX; page += 1) {
    const data = await ghGet(fetchImpl, `repos/${oma}/actions/workflows/${CENTRAL_WORKFLOW_FILE}/runs?per_page=100&page=${page}&event=workflow_dispatch`, token);
    if (!data || !Number.isSafeInteger(data.total_count) || !Array.isArray(data.workflow_runs)) return null;
    if (total === null) total = data.total_count;
    else if (data.total_count !== total) return null;
    if (total > 1000) return null;
    all.push(...data.workflow_runs);
    if (all.length >= total || data.workflow_runs.length === 0) break;
  }
  if (all.length !== total) return null;
  const ids = new Set();
  for (const r of all) {
    if (!r || !Number.isSafeInteger(r.id) || ids.has(r.id)) return null;
    ids.add(r.id);
  }
  if (!ids.has(cur)) return null;
  return all;
}

// 목록에서 중복 호출 판정용 이전 실행 ID 를 고른다. 목록이 null 이면 null(판정 불가).
export function priorRunsFrom(all, headKey, currentRunId) {
  const cur = Number(currentRunId);
  if (!Array.isArray(all) || !Number.isSafeInteger(cur) || cur <= 0) return null;
  const blocking = [];
  for (const r of all) {
    if (r.id === cur) continue;
    const title = r.display_title;
    if (typeof title !== "string" || !title.startsWith("central:")) return null;
    // 형식이 틀린 central: 이름은 건너뛴다. 실행 이름과 입력 검사가 같은 원본 값을 쓰고, 정규식이 허용 입력을 모두 받으므로
    // 그런 실행은 호출 전에 거절되어 유료 호출이 없었다(시험으로 고정). 대소문자·공백 정규화는 하지 않는다.
    const m = RUN_TITLE_RE.exec(title);
    if (!m) continue;
    // 이전 실행은 현재보다 작은 실행 번호만 센다. 같은 키는 concurrency 로 직렬화되고, 재실행은 run_attempt 로 막히므로
    // 먼저 돈 실행이 나중 실행을 막지 않게 한다(두 번 눌러도 호출은 한 번). 나중 번호 실행은 전수 확인 대상이지만 이전 실행이 아니다.
    if (`central:${m[1]}#${m[2]}@${m[3]}` === headKey && r.id < cur) blocking.push(String(r.id));
  }
  return blocking;
}

// 기존 계약 유지: 이전 실행 ID 목록(또는 판정 불가 null). 내부는 실행 목록 조회와 고르기로 나뉜다.
export async function readPriorRuns({ fetchImpl, token, oma, headKey, currentRunId }) {
  const all = await readRunList({ fetchImpl, token, oma, currentRunId });
  return all === null ? null : priorRunsFrom(all, headKey, currentRunId);
}

// RPL-541 중앙 DELTA: 같은 목록의 후보 실행 job 로그에서 기준점 줄을 찾는다(추가 목록 조회 없음, 로그 크기 상한 있음).
// 후보 하나의 조회·형식 실패는 그 후보만 건너뛴다. 찾지 못하면 null → 호출자는 전체 검수(FULL)로 간다.
const LOG_CAP_BYTES = 2 * 1024 * 1024;
async function ghText(fetchImpl, path, token) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "auto-review-central" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetchImpl(`${API}/${path}`, { method: "GET", headers });
  if (!res || !res.ok) throw new Error("GitHub 로그 조회 실패");
  const text = await res.text();
  if (typeof text !== "string" || text.length > LOG_CAP_BYTES) throw new Error("로그 크기 상한 초과");
  return text;
}
export async function readDeltaBaseline({ fetchImpl, token, oma, all, input, currentRunId, promptVersion }) {
  const cands = centralBaselineCandidates(all, { repo: input.repo, pr: input.pr, head: input.head, depth: input.depth, currentRunId: Number(currentRunId) });
  for (const c of cands) {
    try {
      const jobs = await ghGet(fetchImpl, `repos/${oma}/actions/runs/${c.id}/jobs?per_page=100`, token);
      const job = Array.isArray(jobs?.jobs) ? jobs.jobs.find((j) => j?.name === "central-review") : null;
      if (!job || !Number.isSafeInteger(job.id)) continue;
      const log = await ghText(fetchImpl, `repos/${oma}/actions/jobs/${job.id}/logs`, token);
      const mb = findCentralBaseline(log, { repo: input.repo, pr: input.pr, head: c.head, depth: input.depth, promptVersion });
      if (mb) return { runId: c.id, prevSha: c.head, prevMergeBase: mb };
    } catch {
      // 후보 하나의 실패는 기준점 없음과 같다(다른 후보를 본다).
    }
  }
  return null;
}

// 대상 저장소 git 객체만 가져온다. 체크아웃하지 않고, 훅·서브모듈·외부 diff 를 끈다. 예외는 호출자가 판정 불가로 막는다.
function fetchTargetObjects({ dir, url, pr, baseSha, headSha }) {
  const git = (args) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", dir, ...args], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: "0", HOME: dir },
    });
  git(["init", "-q"]);
  git(["fetch", "--no-tags", "--no-recurse-submodules", "--quiet", url, `+refs/pull/${pr}/head:refs/central/head`]);
  git(["fetch", "--no-tags", "--no-recurse-submodules", "--quiet", url, `${baseSha}:refs/central/base`]);
  if (git(["rev-parse", "refs/central/head"]).trim() !== headSha) throw new Error("가져온 PR HEAD 가 입력 HEAD 와 다름");
  if (git(["rev-parse", "refs/central/base"]).trim() !== baseSha) throw new Error("가져온 base 가 PR 기록과 다름");
  return (args) => git(args);
}

// 전체 실행. 판정이 막히면 호출 0회로 BLOCKED 결과를 돌려준다. 예외를 밖으로 던지지 않는다.
// 고위험 파일 수: 파일 목록을 읽기 전에 막히면 UNKNOWN, 읽은 뒤 막히면 실제 수다(0으로 잘못 보이지 않게 한다).
export async function runCentral(args) {
  const holder = { high: "UNKNOWN" };
  const out = await runCentralCore({ ...args, holder });
  const parsed = parseCentralInput({ repo: args.env?.REPO, pr: args.env?.PR, depth: args.env?.DEPTH, head: args.env?.HEAD });
  const oma = args.env?.GITHUB_REPOSITORY ?? "ranikun-labs/oh-my-ai";
  // 실행 요약의 이전 실행 링크용. 형식이 틀리면 링크를 만들지 않는다.
  const runsBase = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(oma) ? `https://github.com/${oma}/actions/runs/` : null;
  return { ...out, highRiskCount: holder.high, input: parsed.ok ? parsed.input : null, runsBase };
}
async function runCentralCore({ env, fetchImpl, token, targetUrlFor = (repo) => `https://github.com/${repo}.git`, workRoot = tmpdir(), holder }) {
  const repo = env.REPO;
  const pr = env.PR;
  const head = env.HEAD;
  const depth = env.DEPTH;
  const parsed = parseCentralInput({ repo, pr, depth, head });
  if (!parsed.ok) return { result: blockedResult(checkedView(repo, pr, head), parsed.reasons), exitCode: 0, dedupeKey: null };
  const input = parsed.input;
  const key = centralDedupeKey(input);
  const oma = env.GITHUB_REPOSITORY ?? "ranikun-labs/oh-my-ai";
  // 재실행(run_attempt 가 1 이 아님, 없음 포함)은 같은 실행 ID 를 공유하므로 중복 확인이 틀릴 수 있다. 조회 전에 막는다.
  if (env.GITHUB_RUN_ATTEMPT !== "1") return { result: blockedResult(input, ["재실행이거나 실행 시도 번호 확인 불가(중복 확인 불가)"]), exitCode: 0, dedupeKey: key };
  if (!/^[0-9]{1,18}$/.test(env.GITHUB_RUN_ID ?? "")) return { result: blockedResult(input, ["현재 실행 ID 확인 불가(중복 확인 불가)"]), exitCode: 0, dedupeKey: key };
  // 중앙 전용 연결 식별자. 비어 있으면 기존 라벨 경로의 식별자로 대체하지 않고 호출 0회로 NOT_RUN 한다.
  if (typeof env.ANTHROPIC_FEDERATION_RULE_ID !== "string" || env.ANTHROPIC_FEDERATION_RULE_ID.trim() === "") {
    return { result: resultWith("NOT_RUN", input, ["중앙 전용 연결 식별자(ANTHROPIC_CENTRAL_FEDERATION_RULE_ID) 없음"], " (호출 0회)"), exitCode: 0, dedupeKey: key };
  }

  const safe = async (fn) => {
    try {
      return await fn();
    } catch {
      return null;
    }
  };
  const facts = await safe(() => readFacts({ fetchImpl, token, repo, pr: input.pr }));
  const paths = await safe(() => readChangedFiles({ fetchImpl, token, repo, pr: input.pr }));
  if (Array.isArray(paths)) holder.high = judgeCentralPaths(paths, depth).high_risk.length;
  const runList = await safe(() => readRunList({ fetchImpl, token, oma, currentRunId: env.GITHUB_RUN_ID }));
  const priorRuns = runList === null ? null : priorRunsFrom(runList, centralHeadKey(input), env.GITHUB_RUN_ID);
  const decision = decideCentralRun({ repo, pr: input.pr, depth, head, facts, paths, priorRuns });
  if (!decision.call) return { result: blockedResult(input, decision.reasons), exitCode: 0, dedupeKey: key };
  // RPL-541 중앙 DELTA: 호출을 하기로 한 뒤에만 기준점을 찾는다(추가 조회는 실행 목록의 후보 로그뿐). 실패·없음이면 null → 전체 검수.
  const baseline = await safe(() => readDeltaBaseline({ fetchImpl, token, oma, all: runList, input, currentRunId: env.GITHUB_RUN_ID, promptVersion: PROMPT_VERSION }));

  const work = mkdtempSync(join(workRoot, "auto-review-central-"));
  try {
    let git;
    try {
      git = fetchTargetObjects({ dir: work, url: targetUrlFor(repo), pr: input.pr, baseSha: facts.baseSha, headSha: head });
    } catch {
      return { result: blockedResult(input, ["대상 저장소 git 객체 가져오기 실패(판정 불가)"]), exitCode: 0, dedupeKey: key };
    }
    // 목적(PR 제목·본문)은 기존 경로(GITHUB_EVENT_PATH 의 pull_request)로 전달한다. 본문은 작성자의 주장으로만 쓰인다.
    const eventPath = join(work, "event.json");
    writeFileSync(eventPath, JSON.stringify({ pull_request: { number: input.pr, title: facts.title, body: facts.body, head: { sha: head } } }));
    const runEnv = Object.fromEntries(Object.entries(env).filter(([k]) => ENV_PREFIXES.test(k)));
    runEnv.GITHUB_EVENT_PATH = eventPath;
    // 유료 호출 직전 PR 사실을 다시 확인한다(HEAD·상태·대상 브랜치·포크·공개 여부).
    const beforeCall = async () => {
      const again = await safe(() => readFacts({ fetchImpl, token, repo, pr: input.pr }));
      const j = judgeCentralFacts(again, input);
      return j.ok ? { ok: true } : { ok: false, reason: `호출 직전 PR 사실이 바뀌었거나 확인 불가: ${j.reasons.join(", ")}` };
    };
    const result = await runAutoReviewCi({
      repo,
      pr: input.pr,
      headSha: head,
      baseSha: facts.baseSha,
      env: runEnv,
      fetchImpl,
      git,
      pathBlocked: (p) => isCentralBlockedPath(p, depth),
      beforeCall,
      prevSha: baseline?.prevSha ?? null,
      prevMergeBase: baseline?.prevMergeBase ?? null,
    });
    holder.high = decision.highRisk.length;
    return { result, exitCode: exitCodeFor(result), dedupeKey: key, baselineRunId: baseline?.runId ?? null };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// RPL-541 로그 결과 블록: 실행 로그(gh api .../jobs/{id}/logs)에 같은 결과를 남긴다. 이 저장소는 공개라 로그도 공개다.
// 대상 PR·모델 응답에서 온 글이 줄 맨 앞의 워크플로 명령(::warning, ::add-mask, ::stop-commands 등)이 되지 못하게
// 모든 줄에 고정 접두어를 붙인다. 줄 나누기는 \r\n·\n·\r·U+2028·U+2029 모두 줄 끝으로 본다.
// 입력은 이미 neutralizeText·scrub 을 거친 renderComment 결과(md)만 쓴다. 새 비밀값 검사는 하지 않는다.
const LOG_PREFIX = "[검수] ";
const LOG_LINE_BREAK = /\r\n|\n|\r|\u2028|\u2029/;
const LOG_CONTROL = /[\u0000-\u0008\u000A-\u001F\u007F-\u009F]/g; // 탭(\u0009)은 남긴다. 줄 나누기는 위에서 먼저 나뉜다.
const LOG_HIDDEN_MARKER = /^\s*<!--[\s\S]*-->\s*$/; // 워크플로가 중복 판정에 쓰는 숨은 마커. 로그에는 남기지 않는다.
const modelText = (v) => (typeof v === "string" && v.trim() !== "" ? v : null);
// 로그에서 모델 값은 GitHub 마스킹에만 기대지 않고 고정 문구로 바꾼다. 요청·관측 두 줄 전체를 교체하므로
// renderComment 의 표시용 변형(잘림·감싸기)도 함께 빠진다.
const LOG_MODEL_LINE = /^- (요청|관측) 모델:/;
const LOG_MODEL_MASK = "(로그에서 가림)";
const LOG_ID_MASK = "(모델 식별자 가림)";
export function renderLogBlock(md, result) {
  const req = modelText(result?.model?.requested);
  const obs = modelText(result?.model?.observed);
  // 문자열 일치일 뿐 같은 모델이라는 증명이 아니다. 별칭을 쓰면 아니오가 나올 수 있다.
  const match = !req || !obs ? "UNKNOWN" : req === obs ? "예" : "아니오";
  // 본문 안의 요청·관측 모델 식별자 원문은 문자열 치환으로 가린다. 긴 식별자부터 바꿔 짧은 것이 앞부분을 먼저 가리지 않게 한다.
  const ids = [...new Set([req, obs].filter((v) => v !== null))].sort((a, b) => b.length - a.length);
  const maskIds = (line) => ids.reduce((s, id) => s.split(id).join(LOG_ID_MASK), line);
  const body = String(md ?? "")
    .trimEnd()
    .split(LOG_LINE_BREAK)
    .map((line) => line.replace(LOG_CONTROL, " "))
    .filter((line) => !LOG_HIDDEN_MARKER.test(line))
    .map((line) => {
      const m = LOG_MODEL_LINE.exec(line);
      return m ? `- ${m[1]} 모델: ${LOG_MODEL_MASK}` : maskIds(line);
    })
    // 레거시 워크플로 명령 형식 ##[ 는 줄 중간에서도 해석될 수 있어 공백을 넣어 끊는다.
    .map((line) => line.replaceAll("##[", "## ["));
  return [
    "===== 결과 시작 =====",
    ...body,
    `- 모델 식별자 문자열 일치: ${match}`,
    "===== 결과 끝 =====",
  ].map((line) => `${LOG_PREFIX}${line}`).join("\n");
}

// 실행 요약 본문. 이전 실행 줄은 최종 결과가 DELTA 이고 기준 실행 번호가 있을 때만 쓴다.
export function buildSummaryMd({ result, highRiskCount, baselineRunId, runsBase }) {
  // 실행 요약에 대상 저장소와 PR 번호를 먼저 보인다(형식이 맞는 값만, 아니면 UNKNOWN).
  const target = `- 대상 저장소·PR: ${result.repo ?? "UNKNOWN"}#${result.pr ?? "UNKNOWN"}`;
  const scope = `- 고위험 파일: ${highRiskCount}개. 이 결과는 참고 의견이며 필수 독립 검수와 Owner 확인을 대체하지 않음`;
  // 이전 중앙 검수 이후 변경분만 검수했을 때만 이전 실행 링크를 적는다(이전 지적의 종결은 이 결과로 확인되지 않는다).
  const prevLine = result.scope?.kind === "DELTA" && baselineRunId !== null && baselineRunId !== undefined && runsBase
    ? `- 이전 검수 실행: ${runsBase}${baselineRunId} (이전 지적이 닫혔는지는 이 결과로 확인되지 않음)\n`
    : "";
  return `${target}\n${scope}\n${prevLine}\n${renderComment(result)}`;
}

async function main() {
  const token = process.env.GITHUB_TOKEN ?? "";
  const { result, exitCode, highRiskCount, input, baselineRunId, runsBase } = await runCentral({ env: process.env, fetchImpl: fetch, token });
  const md = buildSummaryMd({ result, highRiskCount, baselineRunId, runsBase });
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  if (process.env.OUT_DIR) writeFileSync(join(process.env.OUT_DIR, "auto-review-central.md"), md);
  // 다음 실행이 job 로그에서 읽는 기계용 기준점 줄. 로그 블록 밖에 쓴다(적격 조건이 아니면 쓰지 않는다).
  const baseline = input ? centralBaselineLine({ result, repo: input.repo, pr: input.pr, head: input.head, depth: input.depth, promptVersion: PROMPT_VERSION }) : null;
  if (baseline) process.stdout.write(`${baseline}\n`);
  process.stdout.write(`auto-review-central: ${result.status}\n`);
  process.stdout.write(`${renderLogBlock(md, result)}\n`);
  process.exitCode = exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.stderr.write("auto-review-central: 예기치 않은 오류(원문 미기록)\n");
    process.exitCode = 1;
  });
}
