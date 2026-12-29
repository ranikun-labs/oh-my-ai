// 도구 knowledge_resolve (읽기 전용, RPL-357 3단계). 설계: docs/architecture/knowledge-mcp-tools.md §5.1·§7.
// 판정은 scripts/lib/knowledge-core.mjs의 judgeSnapshot을 그대로 부른다(복사하지 않는다).
// 파일은 scripts/lib/knowledge-github.mjs 읽기 어댑터가 고정 커밋 SHA 기준으로 준다. 쓰기 경로는 없다.
// 허용 레포는 config/knowledge-repos.json 목록으로 고정한다. 입력으로 다른 주소를 받지 않는다.
// 토큰은 환경변수 OHMYAI_GITHUB_TOKEN에서만 읽는다. 응답·오류·로그에 넣지 않는다.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { judgeSnapshot, keywordsOf } from "../../../scripts/lib/knowledge-core.mjs";
import {
  DEFAULT_MAX_REQUESTS, DEFAULT_TOTAL_BUDGET_MS, GithubReadError, createCallBudget, parseGithubRemote, readGithubSnapshot,
} from "../../../scripts/lib/knowledge-github.mjs";
import { loadRepoConfig } from "../../../scripts/lib/knowledge-resolve.mjs";
import { schemaErrors } from "./json-schema-lite.mjs";

export const TOOL_NAME = "knowledge_resolve";
// v2(RPL-573 §12): effective_from, coverage 6개 필드, source_kind·source_revision, source_removed. v1 필드는 그대로다.
export const TOOL_SCHEMA_VERSION = 2;
export const TOKEN_ENV = "OHMYAI_GITHUB_TOKEN";
// 공개 베타 허용 목록(RPL-357). 쉼표로 구분한 "owner/repo" 목록. 기본(미설정·빈 값)은 전부 거부(fail-closed).
export const PUBLIC_ALLOWLIST_ENV = "OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST";
// 압축 묶음 읽기 스위치(RPL-294). 값이 정확히 "on"일 때만 쓴다. 기본은 꺼짐(파일별 읽기).
export const TARBALL_ENV = "OHMYAI_KNOWLEDGE_TARBALL";
// 묶음을 쓰지 못해 파일별 읽기로 넘어간 기록. 레포 id와 고정 사유 코드만 남긴다.
const logFallback = (repo, code) => console.log(JSON.stringify({ level: "warn", event: "knowledge_tarball_fallback", repo, code }));
const OWNER_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/**
 * 허용 목록 문자열을 소문자 "owner/repo" 배열로 바꾼다. 형식에 맞지 않는 항목은 버린다.
 * 버리는 방향은 목록을 좁히는 쪽이므로 fail-closed와 맞는다. 잘못된 항목은 그 레포만 거부된다.
 */
export function parsePublicAllowlist(value) {
  if (typeof value !== "string") return [];
  const out = new Set();
  for (const raw of value.split(",")) {
    const item = raw.trim();
    if (!OWNER_REPO_RE.test(item)) continue;
    const [owner, repo] = item.split("/");
    if ([owner, repo].some(n => n === "." || n === "..")) continue;
    out.add(item.toLowerCase());
  }
  return [...out];
}
// 응답 크기 상한(설계 §7 "상한은 측정 후 정한다"의 임시값). 넘치면 잘라내고 truncated_results로 표시한다.
export const MAX_RESULTS = 50;
export const MAX_EXCLUDED = 50;
export const MAX_WARNINGS = 50;
export const DEFAULT_TYPES = Object.freeze(["spec", "adr", "decision"]);
const NOTE = "결과 없음 ≠ 문서 없음. coverage.state가 ok가 아닌 레포는 결과에서 빠졌다(fail-closed). verified는 이번 요청에서 고정한 GitHub 커밋 SHA 기준이다. 이 도구는 로컬 파일·.git/info/exclude·오프라인 상태를 보지 않는다.";

const CONTRACT_PATH = fileURLToPath(new URL("../../../contracts/knowledge-resolve.schema.json", import.meta.url));
let cachedContract = null;
export function loadToolContract() {
  if (cachedContract === null) cachedContract = JSON.parse(fs.readFileSync(CONTRACT_PATH, "utf8"));
  return cachedContract;
}

let cachedRepos = null;
/** 허용 레포 목록(config/knowledge-repos.json). 프로세스당 한 번만 읽는다. */
export function loadKnowledgeRepos() {
  if (cachedRepos === null) cachedRepos = loadRepoConfig();
  return cachedRepos;
}

/**
 * 입력 검사. 반환: 오류 문자열 배열(빈 배열이면 통과). 입력 값은 오류 문구에 넣지 않는다.
 * allowedRepoIds: 허용 레포 id 목록. 이 밖의 id는 거부한다.
 */
export function validateToolInput(args, { allowedRepoIds }) {
  const contract = loadToolContract();
  const errors = schemaErrors(args, contract.input, contract.input, "input");
  if (Array.isArray(args.repos)) {
    if (args.repos.length === 0) errors.push("input.repos: minItems");
    if (new Set(args.repos).size !== args.repos.length) errors.push("input.repos: uniqueItems");
    if (args.repos.some(id => !allowedRepoIds.includes(id))) errors.push("input.repos: not_allowed");
  }
  if (Array.isArray(args.types)) {
    if (args.types.length === 0) errors.push("input.types: minItems");
    if (new Set(args.types).size !== args.types.length) errors.push("input.types: uniqueItems");
  }
  return errors;
}

/** 출력 검사. 실패하면 app.mjs가 응답을 내보내지 않는다. */
export function outputErrors(output) {
  const contract = loadToolContract();
  return schemaErrors(output, contract.output, contract.output, "output");
}

const WARN_RETRY = at => (at ? ` 재시도 가능 시각: ${at}.` : "");

// MCP coverage 항목: 6개 필드만 쓴다(§12.8 Q7). 읽지 못한 원천은 sha가 null이다(§12.4).
// source_revision은 manifest_sha와 같은 고정 커밋 SHA다(§12.4). source_kind는 지금 git만 쓴다.
const coverageOf = (state, reason, sha, verified) => ({
  state, reason, manifest_sha: sha, verified, source_kind: "git", source_revision: sha,
});

// 레포 한 개를 읽고 판정한다. 실패는 레포 상태로 바꾸고, 다른 레포에 번지지 않는다.
async function resolveOne(repo, { fetchImpl, token, opts, keys, readOptions, allowlist }) {
  const id = repo.id;
  let read;
  try {
    // 허용 목록 검사는 GitHub 호출 전에 한다. 목록에 없으면 요청을 보내지 않는다.
    const parsed = parseGithubRemote(repo.remote);
    const key = parsed ? `${parsed.owner}/${parsed.repo}`.toLowerCase() : null;
    if (key === null || !allowlist.includes(key)) throw new GithubReadError("repo_not_allowed");
    // 공개 여부는 읽기 직전에 확인한다(requirePublic). private이거나 확인에 실패하면 읽지 않는다.
    read = await readGithubSnapshot(repo, {
      fetchImpl, token, ...readOptions, requirePublic: true, onTarballFallback: code => logFallback(id, code),
    });
  } catch (e) {
    const err = e instanceof GithubReadError ? e : new GithubReadError("internal_error");
    return {
      coverage: coverageOf(err.state, err.reason, null, false),
      warnings: [{ repo: id, code: err.reason, message: `${err.message}${WARN_RETRY(err.retryAt)}` }],
      judged: null,
    };
  }
  let snap;
  try {
    snap = judgeSnapshot({ repoId: id, ref: repo.branch, source: read.source, opts, keys, v2: true });
  } catch (e) {
    // 원천 예외(예: 무시 판정 실패)는 그 레포만 제외한다(fail-closed). 원문 메시지는 내보내지 않는다.
    const err = e instanceof GithubReadError ? e : new GithubReadError("internal_error");
    return {
      coverage: coverageOf(err.state, err.reason, read.sha, false),
      warnings: [{ repo: id, code: err.reason, message: err.message }],
      judged: null,
    };
  }
  const coverage = coverageOf(snap.state, null, read.sha, snap.state === "ok");
  const warnings = snap.warnings.map(w => ({ repo: id, code: w.code, message: w.message }));
  return { coverage, warnings, judged: snap.state === "ok" ? snap.judged : null };
}

const toResult = (r, verified) => ({
  repo: r.repo,
  id: r.id,
  path: r.path,
  type: r.type,
  title: r.title ?? null,
  status: r.status ?? null,
  ...(r.status_raw !== undefined ? { status_raw: r.status_raw } : {}),
  eligibility: r.eligibility,
  ...(r.reason ? { reason: r.reason } : {}),
  effective_scope: r.effective_scope ?? null,
  superseded_by: r.superseded_by ?? [],
  matched: r.matched ?? [],
  effective_from: r.effective_from ?? null,
  verified,
  // 내부 표지: 응답 경고를 고를 때만 쓴다. 응답 항목에는 나가지 않는다(finalize에서 뗀다).
  _effective_from_invalid: r.effective_from_invalid === true,
});

const toExcluded = (e, verified) => ({
  repo: e.repo,
  id: e.id,
  path: e.path,
  type: e.type,
  title: e.title ?? null,
  status: e.status ?? null,
  ...(e.status_raw !== undefined ? { status_raw: e.status_raw } : {}),
  reason: e.reason,
  superseded_by: e.superseded_by ?? [],
  effective_from: e.effective_from ?? null,
  verified,
  _effective_from_invalid: e.effective_from_invalid === true,
});

// 응답에 나가는 항목에서 내부 표지를 뗀다.
const publicItem = ({ _effective_from_invalid, ...rest }) => rest;

// effective_from 형식 오류 경고. 응답에 실제로 나온 문서에만 낸다(경고는 MAX_WARNINGS에서 잘리므로).
// 메시지에는 id와 경로만 쓴다. 원문 값은 쓰지 않는다(§12.3).
const effectiveFromWarning = item => ({
  repo: item.repo,
  code: "effective_from_invalid",
  message: `${item.id}: ${item.path} effective_from 값이 날짜 형식이 아니어서 null로 표시했다 (판정 영향 없음)`,
});

/**
 * 도구 정의를 만든다. 계약 파일이나 허용 목록을 못 읽으면 던진다(호출측 app.mjs가 이 도구만 뺀다).
 * 배포 패키지에 계약·설정이 빠져도 model_policy·tech_hive_check_draft는 계속 돌아야 하므로 이 격리가 필요하다.
 */
export function buildKnowledgeToolDef({ repos, env, fetchImpl, readOptions } = {}) {
  const list = repos ?? loadKnowledgeRepos();
  const allowedRepoIds = list.map(r => r.id);
  const contract = loadToolContract();
  return {
    name: TOOL_NAME,
    toolSchemaVersion: TOOL_SCHEMA_VERSION,
    description: "docs 레포 4개(허용 목록 고정)에서 주제에 맞는 현재 유효 문서를 고른다(spec·adr·decision). GitHub 고정 커밋 SHA 기준 읽기 전용이며 쓰지 않는다. 레포 하나라도 읽지 못하면 그 레포는 결과에서 빠지고 coverage에 이유가 남는다. 결과 없음은 문서 없음이 아니다.",
    inputSchema: contract.input,
    outputSchema: contract.output,
    title: "Knowledge Document Resolver",
    annotations: { title: "Knowledge Document Resolver", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: args => runKnowledgeResolve(args, {
      repos: list, env, fetchImpl: fetchImpl ?? globalThis.fetch, readOptions,
    }),
    summarize: summaryLine,
    validateInput: args => validateToolInput(args, { allowedRepoIds }),
    validateOutput: outputErrors,
  };
}

/**
 * 도구 본체. args는 validateToolInput을 통과했다고 가정한다.
 * options: repos(허용 목록), env(토큰), fetchImpl(테스트 주입), readOptions(timeoutMs·budgetMs 등 테스트용).
 */
export async function runKnowledgeResolve(args, { repos, env = process.env, fetchImpl = globalThis.fetch, readOptions = {} } = {}) {
  const selected = repos.filter(r => !args.repos || args.repos.includes(r.id));
  const types = args.types ?? [...DEFAULT_TYPES];
  const includeDraft = args.include_draft ?? false;
  const includePartial = args.include_partial ?? true;
  const keys = keywordsOf(args.topic);
  const opts = { types, includeDraft, noPartial: !includePartial };
  const token = env[TOKEN_ENV] || null;
  const allowlist = parsePublicAllowlist(env[PUBLIC_ALLOWLIST_ENV]);
  // 호출 한 번의 예산(시간·GET 횟수)은 레포들이 함께 쓴다. 람다 제한시간(10초)보다 짧게 잡는다.
  const { totalBudgetMs, maxRequests, ...perRepoOptions } = readOptions;
  const budget = createCallBudget({
    totalMs: totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS,
    maxRequests: maxRequests ?? DEFAULT_MAX_REQUESTS,
  });

  // 레포별 읽기는 독립이다. 실패한 레포는 coverage에 이유를 남기고 나머지는 계속한다.
  const settled = await Promise.all(selected.map(repo => resolveOne(repo, {
    fetchImpl, token, opts, keys, allowlist, readOptions: { ...perRepoOptions, budget, tarball: env[TARBALL_ENV] === "on" },
  })));

  const coverage = {};
  const allResults = [];
  const allExcluded = [];
  const allWarnings = [];
  const decisions = { results: [], excluded: [] };
  selected.forEach((repo, i) => {
    const s = settled[i];
    coverage[repo.id] = s.coverage;
    allWarnings.push(...s.warnings);
    if (s.judged) {
      allResults.push(...s.judged.results.map(r => toResult(r, true)));
      allExcluded.push(...s.judged.excluded.map(e => toExcluded(e, true)));
      decisions.results.push(...(s.judged.decisions?.results ?? []).map(r => toResult(r, true)));
      decisions.excluded.push(...(s.judged.decisions?.excluded ?? []).map(e => toExcluded(e, true)));
    }
  });
  // 결정 기록 파일의 결정(RPL-683)은 모든 문서 뒤에 붙인다. 상한에서 기존 문서를 밀어내지 않는다.
  allResults.push(...decisions.results);
  allExcluded.push(...decisions.excluded);

  // 응답에 실제로 나갈 항목(잘린 뒤)에서만 effective_from 경고를 만든다. 그 뒤 경고 목록 전체를 자른다.
  const shownResults = allResults.slice(0, MAX_RESULTS);
  const shownExcluded = allExcluded.slice(0, MAX_EXCLUDED);
  const allWarningsFinal = [
    ...allWarnings,
    ...[...shownResults, ...shownExcluded].filter(x => x._effective_from_invalid).map(effectiveFromWarning),
  ];
  return {
    schema_version: 1,
    tool_schema_version: TOOL_SCHEMA_VERSION,
    source: "github",
    query: {
      topic: keys.length ? args.topic ?? null : null,
      repos: selected.map(r => r.id),
      types,
      include_draft: includeDraft,
      include_partial: includePartial,
    },
    coverage,
    results: shownResults.map(publicItem),
    excluded: shownExcluded.map(publicItem),
    warnings: allWarningsFinal.slice(0, MAX_WARNINGS),
    truncated_results: {
      results: allResults.length > MAX_RESULTS,
      excluded: allExcluded.length > MAX_EXCLUDED,
      warnings: allWarningsFinal.length > MAX_WARNINGS,
    },
    counts: { results: allResults.length, excluded: allExcluded.length, warnings: allWarningsFinal.length },
    note: NOTE,
  };
}

/** content 텍스트 한 줄 요약. 전체 판정은 structuredContent에 있다. */
export function summaryLine(output) {
  const states = Object.entries(output.coverage).map(([id, c]) => `${id}=${c.state}`).join(", ");
  const trunc = output.truncated_results.results ? " (결과 잘림)" : "";
  return `knowledge_resolve: 결과 ${output.counts.results}개${trunc}, 제외 ${output.counts.excluded}개. 레포 상태: ${states}`;
}
