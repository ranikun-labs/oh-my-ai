// RPL-357 3단계: GitHub 읽기 어댑터. 서버의 knowledge_resolve 가 쓰는 파일 원천을 만든다.
// 설계: docs/architecture/knowledge-mcp-tools.md §4 어댑터 B, §7 실패 모드.
//
// 흐름: 브랜치 헤드 커밋 SHA 고정 → 그 커밋의 트리(recursive) → 고정된 blob SHA만 읽기.
// 한 번 고정한 SHA 밖의 데이터는 읽지 않는다(한 응답 안에서 SHA가 섞이지 않는다).
//
// 압축 묶음(options.tarball, 기본 꺼짐, RPL-294): 같은 SHA의 묶음을 한 번 받고 파일마다 blob SHA를 트리와 대조한다.
// 묶음을 쓸 수 없으면 파일별 읽기로 넘어간다. 가져오는 방법만 다르고 판정·상한은 같다.
//
// 안전 규칙:
//  - 호출은 GET만 한다. 쓰기 API 경로는 이 파일에 없다(테스트가 확인한다).
//  - 실패는 GithubReadError 하나로만 던진다. 메시지는 고정 문구다. 응답 본문·헤더·토큰·URL은 넣지 않는다.
//  - truncated 트리, 해석 못 하는 .gitignore, 하위 .gitignore, 상한 초과는 structure_error(그 레포 제외, fail-closed).
//  - 심볼릭 링크(120000)와 서브모듈(160000)은 건너뛴다. 로컬 walkMarkdown 과 같다.
//
// 알려진 차이(설계 §3과 같다): .gitignore 는 루트 파일의 단순 패턴만 해석한다(*, 끝 / , 앞 / 기준 경로).
// 부정(!), **, [], ?, 백슬래시 이스케이프는 해석 불가로 보고 레포를 제외한다.
// .git/info/exclude 와 전역 excludes 는 API로 볼 수 없어 반영하지 않는다(로컬 CLI의 check-ignore 와 다를 수 있다).
import crypto from "node:crypto";
import { MANIFEST_FILE } from "./knowledge-core.mjs";
import { TARBALL_LIMITS, TarballError, readTarball } from "./knowledge-tarball.mjs";

export const DEFAULT_API_BASE = "https://api.github.com";
// 요청 한 건의 시간 제한. 전체 예산(DEFAULT_TOTAL_BUDGET_MS)보다 작아야 한다.
export const DEFAULT_TIMEOUT_MS = 4000;
// 호출 한 번(4개 레포 합계)의 시간 예산. 서버 람다 제한시간(lambda-pilot.sh FUNCTION_TIMEOUT=10초)보다 작아야 한다.
export const DEFAULT_TOTAL_BUDGET_MS = 7000;
// 호출 한 번의 GET 총합 상한. 4개 레포 콜드 호출은 약 141회가 필요해 120으로는 모자란다.
// 141 수치는 손으로 기록한 값이다(측정 코드 없음). 이 상한이 141 이상인지는 server/test/beta-knowledge-github.test.mjs 의 '기본 예산' 테스트가 검사한다.
export const DEFAULT_MAX_REQUESTS = 200;
export const MAX_MARKDOWN_FILES = 300;
export const MAX_TOTAL_BYTES = 5 * 1024 * 1024;
// (레포, 커밋 SHA) 기준 메모리 캐시의 상한. LRU로 밀어낸다. 커밋 SHA는 불변이라 내용이 낡지 않는다.
export const CACHE_MAX_ENTRIES = 8;
export const CACHE_MAX_BYTES = 8 * 1024 * 1024;
const BLOB_CONCURRENCY = 6;

// 정본 후보에서 빼는 디렉터리 (knowledge-local.mjs 의 SKIP_DIRS 와 같은 목록).
const SKIP_DIRS = new Set([".git", "node_modules", "source-inputs", "templates", ".github"]);
const OWNER_RE = /^[A-Za-z0-9._-]+$/;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// reason → 상태와 고정 문구. 응답·로그에는 이 문구만 나간다.
export const GITHUB_REASONS = Object.freeze({
  unsupported_remote: { state: "structure_error", message: "레포 주소가 GitHub 형식이 아니다. 설정을 확인하라(제외)." },
  github_unauthorized: { state: "unreachable", message: "GitHub 인증이 거부됐다(401). 토큰 설정을 확인하라. '문서 없음'이 아니다." },
  github_forbidden: { state: "unreachable", message: "GitHub 접근이 거부됐다(403). 권한 또는 레포 설정을 확인하라. '문서 없음'이 아니다." },
  github_rate_limited: { state: "unreachable", message: "GitHub 요청 한도에 걸렸다(429 또는 403). 잠시 후 다시 시도하라. '문서 없음'이 아니다." },
  github_not_found: { state: "unreachable", message: "레포 또는 브랜치를 찾지 못했다(404). 레포 설정 또는 권한을 확인하라. '문서 없음'이 아니다." },
  github_unavailable: { state: "unreachable", message: "GitHub 서버 오류(5xx)로 읽지 못했다. '문서 없음'이 아니다." },
  github_unexpected: { state: "unreachable", message: "GitHub 응답 형식이 예상과 달라 읽지 못했다. '문서 없음'이 아니다." },
  network_error: { state: "unreachable", message: "GitHub에 연결하지 못했다. '문서 없음'이 아니다." },
  timeout: { state: "unreachable", message: "GitHub 응답 시간이 초과됐다. '문서 없음'이 아니다." },
  tree_truncated: { state: "structure_error", message: "레포 트리가 API 한도로 잘렸다(truncated). 일부만 읽고 결론 내리지 않는다(제외)." },
  gitignore_unsupported: { state: "structure_error", message: ".gitignore 패턴을 서버가 해석할 수 없다(fail-closed, 제외)." },
  nested_gitignore: { state: "structure_error", message: "하위 디렉터리의 .gitignore가 있어 서버가 해석할 수 없다(fail-closed, 제외)." },
  too_large: { state: "structure_error", message: "정본 후보 문서 수·용량 또는 호출당 요청 수가 서버 상한을 넘는다(fail-closed, 제외)." },
  internal_error: { state: "structure_error", message: "내부 오류로 읽지 못했다(fail-closed, 제외)." },
  // RPL-357 공개 베타: 허용 목록 밖 레포는 GitHub를 부르기 전에 거부한다(서버 knowledge-resolve.mjs가 사용).
  repo_not_allowed: { state: "unreachable", message: "이 서버의 공개 허용 목록에 없는 레포라 읽지 않았다(GitHub 호출 전 거부). '문서 없음'이 아니다." },
  // RPL-357 공개 베타: 공개(public) 레포로 확인되지 않으면 읽지 않는다. private이거나 확인하지 못한 경우 모두 여기로 온다.
  repo_not_public: { state: "unreachable", message: "레포가 공개(public)로 확인되지 않아 읽지 않았다(fail-closed). '문서 없음'이 아니다." },
});

export class GithubReadError extends Error {
  constructor(reason, { retryAt = null } = {}) {
    super(GITHUB_REASONS[reason]?.message ?? GITHUB_REASONS.internal_error.message);
    this.name = "GithubReadError";
    this.reason = GITHUB_REASONS[reason] ? reason : "internal_error";
    this.state = GITHUB_REASONS[this.reason].state;
    this.retryAt = retryAt;
  }
}

// "https://github.com/owner/repo(.git)" 만 받는다. 다른 호스트·형식, '.'·'..' 이름은 null.
export function parseGithubRemote(remote) {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(String(remote ?? ""));
  if (!m || !OWNER_RE.test(m[1]) || !OWNER_RE.test(m[2])) return null;
  if ([m[1], m[2]].some(n => n === "." || n === "..")) return null;
  return { owner: m[1], repo: m[2] };
}

// 호출 한 번의 예산: 공유 마감 시각과 GET 횟수 상한. 같은 객체를 여러 레포가 함께 쓴다.
export function createCallBudget({ totalMs = DEFAULT_TOTAL_BUDGET_MS, maxRequests = DEFAULT_MAX_REQUESTS } = {}) {
  return { deadline: Date.now() + totalMs, requests: 0, maxRequests };
}

// (레포, 커밋 SHA, 토큰 범위) 키 → { source, bytes }. Map 삽입 순서를 LRU로 쓴다.
// 토큰은 해시 앞 16자만 키에 넣는다(다른 자격 증명의 결과를 섞지 않도록, 값은 저장하지 않는다).
const snapshotCache = new Map();
let snapshotCacheBytes = 0;
export function clearGithubSnapshotCache() {
  snapshotCache.clear();
  snapshotCacheBytes = 0;
}
export function githubSnapshotCacheStats() {
  return { entries: snapshotCache.size, bytes: snapshotCacheBytes };
}
function cacheGet(key) {
  const hit = snapshotCache.get(key);
  if (!hit) return null;
  snapshotCache.delete(key);
  snapshotCache.set(key, hit);
  return hit.source;
}
function cachePut(key, source, bytes) {
  if (bytes > CACHE_MAX_BYTES) return;
  if (snapshotCache.has(key)) return;
  while (snapshotCache.size >= CACHE_MAX_ENTRIES || snapshotCacheBytes + bytes > CACHE_MAX_BYTES) {
    const oldest = snapshotCache.keys().next().value;
    if (oldest === undefined) break;
    snapshotCacheBytes -= snapshotCache.get(oldest).bytes;
    snapshotCache.delete(oldest);
  }
  snapshotCache.set(key, { source, bytes });
  snapshotCacheBytes += bytes;
}

const escapeRe = s => s.replace(/[.+^${}()|\\]/g, "\\$&");

// 루트 .gitignore 를 규칙 목록으로 바꾼다. 해석 못 하는 줄이 있으면 GithubReadError(gitignore_unsupported).
export function compileGitignore(text) {
  const rules = [];
  for (const raw of String(text).split("\n")) {
    const line = raw.replace(/\r$/, "").replace(/\s+$/, "");
    if (line === "" || line.startsWith("#")) continue;
    if (/^\s/.test(line) || line.startsWith("!") || /[\\[?]/.test(line) || line.includes("**")) {
      throw new GithubReadError("gitignore_unsupported");
    }
    let body = line;
    const dirOnly = body.endsWith("/");
    if (dirOnly) body = body.slice(0, -1);
    const anchored = body.includes("/");
    if (body.startsWith("/")) body = body.slice(1);
    if (body === "") throw new GithubReadError("gitignore_unsupported");
    const re = new RegExp(`^${body.split("*").map(escapeRe).join("[^/]*")}$`);
    rules.push({ re, dirOnly, anchored });
  }
  return rules;
}

// "/" 구분 상대경로가 무시 대상인지. 상위 디렉터리가 무시되면 그 안의 파일도 무시된다(git 규칙).
export function isGitignored(rules, rel) {
  const segs = rel.split("/");
  for (let i = 0; i < segs.length; i++) {
    const isDir = i < segs.length - 1;
    const prefix = segs.slice(0, i + 1).join("/");
    for (const r of rules) {
      if (r.dirOnly && !isDir) continue;
      if (r.re.test(r.anchored ? prefix : segs[i])) return true;
    }
  }
  return false;
}

function statusError(res) {
  const h = name => res.headers?.get?.(name) ?? null;
  const s = res.status;
  if (s === 401) return new GithubReadError("github_unauthorized");
  if (s === 404) return new GithubReadError("github_not_found");
  if (s === 429 || (s === 403 && (h("x-ratelimit-remaining") === "0" || h("retry-after") !== null))) {
    const reset = Number(h("x-ratelimit-reset"));
    return new GithubReadError("github_rate_limited", {
      retryAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null,
    });
  }
  if (s === 403) return new GithubReadError("github_forbidden");
  if (s >= 500) return new GithubReadError("github_unavailable");
  return new GithubReadError("github_unexpected");
}

const isAbort = e => e?.name === "AbortError" || e?.name === "TimeoutError";
const discard = res => { res.body?.cancel?.()?.catch?.(() => {}); };

// GET 한 번. 제한 시간은 요청별 timeoutMs 와 호출 예산 잔여 시간 중 짧은 쪽이고, read 가 본문을 다 읽을 때까지 적용한다.
// 자동 재시도는 하지 않는다.
async function get(ctx, url, { headers, redirect }, read) {
  const budget = ctx.budget;
  const left = budget.deadline - Date.now();
  if (left <= 0) throw new GithubReadError("timeout");
  if (budget.requests >= budget.maxRequests) throw new GithubReadError("too_large");
  budget.requests += 1;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.min(ctx.timeoutMs, left));
  try {
    let res;
    try {
      res = await ctx.fetchImpl(url, { method: "GET", headers, signal: ctrl.signal, redirect });
    } catch (e) {
      throw new GithubReadError(isAbort(e) ? "timeout" : "network_error");
    }
    return await read(res, ctrl.signal);
  } finally {
    clearTimeout(timer);
  }
}

const getJson = (ctx, apiPath) => get(ctx, `${ctx.apiBase}${apiPath}`, { headers: ctx.headers, redirect: "error" }, async res => {
  if (res.status !== 200) {
    discard(res);
    throw statusError(res);
  }
  try {
    return await res.json();
  } catch (e) {
    throw new GithubReadError(isAbort(e) ? "timeout" : "github_unexpected");
  }
});

// 이동을 허용하는 주소. 앞부분을 글자 그대로 맞추므로 다른 host·http·사용자 정보·포트는 모두 걸러진다.
const CODELOAD_RE = /^https:\/\/codeload\.github\.com\//;
// 묶음 요청에서 이 상태를 받으면 파일별 읽기로 넘어가지 않는다(한도·권한 문제에 요청을 더 쓰지 않는다).
const TARBALL_FINAL_STATUS = new Set([401, 403, 404, 429]);
const sizeSum = entries => entries.reduce((sum, e) => sum + e.size, 0);

// 고정 커밋의 묶음에서 wanted 파일을 꺼낸다. 반환: Map<경로, Buffer>.
// 파일별 읽기로 넘어가도 되는 실패는 TarballError 와 GithubReadError(network_error) 뿐이다.
async function readFromTarball(ctx, { owner, repo, sha, blobs, wanted }) {
  if (sha.length !== 40) throw new TarballError("sha256_repo");
  // 크기를 모르는 항목이 있으면 합이 NaN 이라 여기서 걸린다.
  if (!(sizeSum(blobs) <= TARBALL_LIMITS.unpacked)) throw new TarballError("unpacked_too_large");
  if (!(sizeSum(wanted) <= TARBALL_LIMITS.kept)) throw new TarballError("kept_too_large");

  // 이동은 자동으로 따라가지 않는다. 이동 주소는 오류·로그에 넣지 않는다.
  const tarballUrl = `${ctx.apiBase}/repos/${owner}/${repo}/tarball/${sha}`;
  const location = await get(ctx, tarballUrl, { headers: ctx.headers, redirect: "manual" }, async res => {
    discard(res);
    if (TARBALL_FINAL_STATUS.has(res.status)) throw statusError(res);
    if (res.status !== 302) throw new TarballError("tarball_status");
    return res.headers.get("location") ?? "";
  });
  if (!CODELOAD_RE.test(location)) throw new TarballError("redirect_not_allowed");

  // 다른 host 이므로 토큰이 든 ctx.headers 를 쓰지 않는다. 두 번째 이동은 200이 아니라서 거부된다.
  const headers = { "User-Agent": ctx.headers["User-Agent"] };
  return get(ctx, location, { headers, redirect: "manual" }, async (res, signal) => {
    if (res.status !== 200) {
      discard(res);
      throw res.status === 429 ? statusError(res) : new TarballError("download_status");
    }
    try {
      return await readTarball(res.body, { needed: new Map(wanted.map(e => [e.path, e])), signal });
    } catch (e) {
      throw signal.aborted ? new GithubReadError("timeout") : e;
    }
  });
}

const isHex = (v, re = SHA_RE) => typeof v === "string" && re.test(v);
const encodePath = p => p.split("/").map(encodeURIComponent).join("/");

async function readBlobText(ctx, owner, repo, sha) {
  if (!isHex(sha)) throw new GithubReadError("github_unexpected");
  const j = await getJson(ctx, `/repos/${owner}/${repo}/git/blobs/${sha}`);
  if (j?.encoding !== "base64" || typeof j.content !== "string") throw new GithubReadError("github_unexpected");
  return Buffer.from(j.content, "base64").toString("utf8");
}

// 항목을 limit 개씩 병렬로 처리한다. 하나라도 실패하면 새 요청을 시작하지 않고 그 오류를 던진다.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  let error = null;
  const worker = async () => {
    while (error === null && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]);
      } catch (e) {
        error ??= e;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (error !== null) throw error;
  return out;
}

const isRegularBlob = e => e?.type === "blob" && (e.mode === "100644" || e.mode === "100755");

/**
 * 레포 한 개의 고정 커밋을 읽어 knowledge-core 의 파일 원천을 돌려준다.
 * spec: { id, remote, branch }. options: { fetchImpl, token, apiBase, timeoutMs, budget | budgetMs·maxRequests, requirePublic }.
 * requirePublic: true 면 읽기 전에 레포 공개 여부를 확인하고, 공개로 확인되지 않으면 repo_not_public 으로 거부한다.
 * tarball: true 면 압축 묶음을 먼저 쓴다. 공개를 확인한 경우(requirePublic)에만 적용한다. onTarballFallback(code): 넘어간 사유 코드.
 * 반환: { sha, source, cached } (source 는 동기 원천: listMarkdown·readFile·exists·isIgnored).
 * 같은 (레포, 커밋 SHA, 토큰 범위)가 캐시에 있으면 ref 조회 한 번만 하고 트리·blob은 다시 받지 않는다.
 * 실패: GithubReadError (reason·state 포함). 그 밖의 예외는 호출측이 internal_error 로 바꾼다.
 */
export async function readGithubSnapshot(spec, options = {}) {
  const parsed = parseGithubRemote(spec.remote);
  if (!parsed) throw new GithubReadError("unsupported_remote");
  const { owner, repo } = parsed;
  const apiBase = options.apiBase ?? DEFAULT_API_BASE;
  const ctx = {
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    apiBase,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    budget: options.budget ?? createCallBudget({ totalMs: options.budgetMs, maxRequests: options.maxRequests }),
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "oh-my-ai-knowledge-reader",
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    },
  };

  // 0) 공개 베타(requirePublic): 레포가 공개(public)로 확인될 때만 읽는다. 호출마다 다시 확인한다.
  // 응답이 없거나 private 값이 없거나 public이 아니면 거부한다(fail-closed). 응답 본문은 저장하지 않는다.
  if (options.requirePublic === true) {
    const info = await getJson(ctx, `/repos/${owner}/${repo}`);
    const isPublic = info?.private === false && (info?.visibility === undefined || info?.visibility === "public");
    if (!isPublic) throw new GithubReadError("repo_not_public");
  }

  // 1) 브랜치 헤드 커밋 SHA를 매번 고정한다. 접두사 일치 목록 응답이나 다른 ref는 404 취급.
  const ref = await getJson(ctx, `/repos/${owner}/${repo}/git/ref/heads/${encodePath(spec.branch)}`);
  if (Array.isArray(ref) || ref?.ref !== `refs/heads/${spec.branch}`) throw new GithubReadError("github_not_found");
  if (ref.object?.type !== "commit" || !isHex(ref.object.sha)) throw new GithubReadError("github_unexpected");
  const sha = ref.object.sha;

  // 2) 같은 커밋을 이미 읽었으면 캐시를 쓴다. 키에 토큰 범위를 넣어 자격 증명이 다른 결과를 섞지 않는다.
  const tokenScope = options.token ? crypto.createHash("sha256").update(options.token).digest("hex").slice(0, 16) : "anon";
  const cacheKey = `${apiBase}\n${owner}/${repo}\n${sha}\n${tokenScope}`;
  const cachedSource = cacheGet(cacheKey);
  if (cachedSource) return { sha, source: cachedSource, cached: true };

  // 3) 커밋 → 트리. 이후 모든 읽기는 이 SHA의 트리만 쓴다.
  // 묶음 경로는 트리를 커밋 SHA로 바로 받아 요청 한 번을 줄인다.
  const useTarball = options.tarball === true && options.requirePublic === true;
  let treeRef = sha;
  if (!useTarball) {
    const commit = await getJson(ctx, `/repos/${owner}/${repo}/git/commits/${sha}`);
    if (!isHex(commit?.tree?.sha)) throw new GithubReadError("github_unexpected");
    treeRef = commit.tree.sha;
  }
  const tree = await getJson(ctx, `/repos/${owner}/${repo}/git/trees/${treeRef}?recursive=1`);
  if (tree?.truncated === true) throw new GithubReadError("tree_truncated");
  if (!Array.isArray(tree?.tree)) throw new GithubReadError("github_unexpected");

  const regular = tree.tree.filter(isRegularBlob);
  const existing = new Set(regular.map(e => e.path));
  const underSkipped = p => p.split("/").slice(0, -1).some(d => SKIP_DIRS.has(d));

  // 4) .gitignore: 하위 파일은 해석하지 않으므로 하나라도 있으면 fail-closed.
  if (regular.some(e => e.path !== ".gitignore" && e.path.split("/").at(-1) === ".gitignore")) {
    throw new GithubReadError("nested_gitignore");
  }
  const rootIgnore = regular.find(e => e.path === ".gitignore");
  const manifestEntry = regular.find(e => e.path === MANIFEST_FILE);
  const mdEntries = regular.filter(e => !underSkipped(e.path) && e.path.toLowerCase().endsWith(".md"));

  let bundle = null;
  if (useTarball) {
    try {
      const wanted = [...mdEntries, rootIgnore, manifestEntry].filter(Boolean);
      bundle = await readFromTarball(ctx, { owner, repo, sha, blobs: tree.tree.filter(e => e?.type === "blob"), wanted });
    } catch (e) {
      const code = e instanceof TarballError ? e.code : e.reason;
      if (!(e instanceof TarballError) && code !== "network_error") throw e;
      options.onTarballFallback?.(code);
    }
  }
  const readText = async e => (bundle ? bundle.get(e.path).toString("utf8") : readBlobText(ctx, owner, repo, e.sha));
  const rules = rootIgnore
    ? compileGitignore(await readText(rootIgnore))
    : [];

  // 5) 정본 후보: 제외 디렉터리 밖의 .md 중 무시 대상이 아닌 것. 로컬 walkMarkdown 과 같은 규칙.
  const mdAll = mdEntries.map(e => e.path).sort();
  const candidateEntries = mdEntries
    .filter(e => !isGitignored(rules, e.path))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // 크기를 모르는 항목은 0으로 세지 않는다. 용량 상한을 우회할 수 없도록 fail-closed.
  if (candidateEntries.some(e => !Number.isInteger(e.size))) throw new GithubReadError("too_large");
  const totalBytes = candidateEntries.reduce((sum, e) => sum + e.size, 0);
  if (candidateEntries.length > MAX_MARKDOWN_FILES || totalBytes > MAX_TOTAL_BYTES) {
    throw new GithubReadError("too_large");
  }

  // 6) 고정된 blob만 읽는다. 목록 원천은 동기 인터페이스라 미리 모두 읽어 둔다.
  const toLoad = [...candidateEntries];
  if (manifestEntry) toLoad.push(manifestEntry);
  const texts = await mapLimit(toLoad, BLOB_CONCURRENCY, readText);
  bundle?.clear(); // 아래 source 가 캐시에 남아도 원본 Buffer 는 붙들지 않게 한다.
  const files = new Map(toLoad.map((e, i) => [e.path, texts[i]]));
  const bytes = texts.reduce((sum, t) => sum + Buffer.byteLength(t), 0);

  const source = {
    listMarkdown: () => [...mdAll],
    readFile(rel) {
      if (!files.has(rel)) throw new Error(`로드되지 않은 파일 읽기 시도: ${rel}`);
      return files.get(rel);
    },
    exists: rel => existing.has(rel),
    isIgnored: rel => isGitignored(rules, rel),
  };
  cachePut(cacheKey, source, bytes);
  return { sha, source, cached: false };
}
