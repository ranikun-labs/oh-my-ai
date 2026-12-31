// RPL-319 Context Resolver (ADR-0009): 작업 주제에 맞는 "현재 유효한" docs 문서만 고른다.
// 개발 하네스 전용 도구다. 제품 Retrieval 의 corpus 선택이 아니다.
//
// 입력: 등록된 docs 레포 4개(config/knowledge-repos.json)의 origin/<branch> 커밋 트리.
// 로컬 작업 트리는 읽지 않는다. 커밋 트리를 임시 디렉터리에 풀어 manifest 를 재생성하고,
// 커밋된 knowledge-manifest.json 과 다르면(drift) 그 레포는 제외한다(fail-closed).
// 판정은 manifest 필드만 쓴다(superseded_scope·remaining_valid_scope·*_notes 포함, RPL-318).
// RPL-357 2단계: 판정은 knowledge-core.mjs(judgeSnapshot), 로컬 파일 읽기는 knowledge-local.mjs 가 맡는다.
// 이 파일에는 git 으로 원격·커밋을 확인하고 임시 트리를 만드는 로컬 어댑터와 조회 CLI 만 남는다.
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TYPES, judgeSnapshot, keywordsOf, sortByRelevance } from "./knowledge-core.mjs";
import { IgnoreCheckError, createSnapshotSource, gitRunFailure, withoutGitRepoEnv } from "./knowledge-local.mjs";
import { hasSshSecret, isAmbiguousRemote, redactGitError, sanitizeUrl } from "./remote-redaction.mjs";

export { judge } from "./knowledge-core.mjs";
export { redactText, sanitizeUrl } from "./remote-redaction.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_CONFIG = path.resolve(here, "..", "..", "config", "knowledge-repos.json");
// 기본 docs 루트 = oh-my-ai 레포 루트의 부모 디렉터리.
export const DEFAULT_ROOT = path.resolve(here, "..", "..", "..");
const NOTE = "결과 없음 ≠ 문서 없음. coverage.state가 ok가 아닌 레포 중 drift·structure_error·manifest_missing·unreachable·remote_mismatch는 결과에서 빠졌고, offline·stale_clone 레포 결과는 최신 원격과 대조되지 않았다(verified=false).";
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
export const DEFAULT_TYPES = ["spec", "adr", "decision"];

export const USAGE_RESOLVE = "usage: ohmyai knowledge resolve [--repos a,b] [--topic \"text\"] [--sort relevance] [--include-draft] [--no-partial] [--types spec,adr,decision] [--offline] [--root <dir>] [--format json|text]";

export class UsageError extends Error {}
// 커밋 트리를 풀 임시 폴더를 만들지 못한 경우(읽기 전용 샌드박스 등). 일반 오류(1)·사용 오류(2)와 구분해 3으로 끝낸다.
export class TmpDirError extends Error {}
export const EXIT_TMP_UNWRITABLE = 3;

export function loadRepoConfig(file = REPO_CONFIG) {
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(data.repos) || data.repos.length === 0) throw new Error(`${file}: repos 배열이 비어 있다`);
  const seen = new Set();
  for (const r of data.repos) {
    if (!r || typeof r.id !== "string" || !ID_RE.test(r.id)) throw new Error(`${file}: 잘못된 repo id ${JSON.stringify(r?.id)}`);
    if (seen.has(r.id)) throw new Error(`${file}: repo id 중복 ${r.id}`);
    if (typeof r.branch !== "string" || !BRANCH_RE.test(r.branch) || r.branch.includes("..")) throw new Error(`${file}: ${r.id} branch 값이 잘못됐다`);
    if (typeof r.remote !== "string" || !r.remote) throw new Error(`${file}: ${r.id} remote 값이 없다`);
    // about(선택): 무엇이 들어 있는 저장소인지 한 줄. 받는 명령 옆에 주석으로 나가므로 줄바꿈을 막는다.
    if (r.about !== undefined && (typeof r.about !== "string" || !r.about.trim() || /[\r\n]/.test(r.about))) throw new Error(`${file}: ${r.id} about 은 비어 있지 않은 한 줄이어야 한다`);
    seen.add(r.id);
  }
  return data.repos;
}

export function parseArgs(args) {
  const o = { repos: null, topic: null, sort: null, includeDraft: false, noPartial: false, types: DEFAULT_TYPES, offline: false, root: null, format: "json" };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`${a} 뒤에 값이 필요하다`);
      i += 1;
      return v;
    };
    if (a === "--repos") o.repos = value().split(",").map(s => s.trim()).filter(Boolean);
    else if (a === "--topic") o.topic = value();
    else if (a === "--sort") o.sort = value();
    else if (a === "--include-draft") o.includeDraft = true;
    else if (a === "--no-partial") o.noPartial = true;
    else if (a === "--types") o.types = value().split(",").map(s => s.trim()).filter(Boolean);
    else if (a === "--offline") o.offline = true;
    else if (a === "--root") o.root = value();
    else if (a === "--format") o.format = value();
    else throw new UsageError(`unknown argument: ${a}`);
  }
  if (o.repos && o.repos.length === 0) throw new UsageError("--repos 값이 비어 있다");
  if (o.types.length === 0 || o.types.some(t => !TYPES.includes(t))) throw new UsageError(`--types 는 ${TYPES.join(",")} 중에서 고른다`);
  if (!["json", "text"].includes(o.format)) throw new UsageError("--format 은 json 또는 text");
  if (o.sort !== null && o.sort !== "relevance") throw new UsageError("--sort 는 relevance 만 쓸 수 있다(생략하면 기본 순서)");
  return o;
}

// 끝까지 실행되지 못하면 status 는 항상 null 이다. 잘린 출력을 status 0 으로 읽지 않게 한다. 사유는 gitRunFailure 로 본다.
export function git(cwd, args, env, timeout = 120000) {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024, env: { ...withoutGitRepoEnv(), ...env } });
  return r.error ? { ...r, status: null } : r;
}

const firstLine = s => String(s ?? "").split("\n").find(Boolean) ?? "";
// 줄을 자르기 전에 지운다. 먼저 자르면 줄바꿈이 든 비밀번호의 앞부분이 남는다.
export const gitError = (r, remote) => gitRunFailure(r) ?? firstLine(redactGitError(r.stderr, remote, r.status));

const AMBIGUOUS_KEY = randomBytes(32);

// 원격 주소를 비교용으로 정규화한다. 프로토콜(https/ssh/git@)·끝 `.git`·`/`·대소문자·쿼리는 무시하고
// host/path 만 본다. 사용자정보(토큰 포함)는 host 앞 부분이라 버려진다. 로컬 경로는 host 가 빈 값이다.
// 인증정보의 끝이 모호한 주소는 host 를 확정할 수 없다. 글자가 똑같은 주소끼리만 같다고 보고,
// 결과에는 주소 대신 실행마다 바뀌는 키로 만든 표식만 담는다(표식에서 비밀번호를 되짚을 수 없다).
export function normalizeRemote(raw) {
  const s = String(raw ?? "").trim();
  if (isAmbiguousRemote(s)) return `ambiguous:${createHmac("sha256", AMBIGUOUS_KEY).update(s).digest("hex")}`;
  let host = "";
  let p = s;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/(.*)$/i.exec(s);
  if (scheme) {
    const rest = scheme[1].replace(/^[^@/]*@/, "");
    const slash = rest.indexOf("/");
    host = slash < 0 ? rest : rest.slice(0, slash);
    p = slash < 0 ? "" : rest.slice(slash);
  } else {
    const scp = /^(?:[^@/]+@)?([^:/]+):(.*)$/.exec(s);
    if (scp) {
      host = scp[1];
      p = scp[2];
    }
  }
  p = p.replace(/[?#][\s\S]*$/, "").toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "").replace(/^\/+/, "");
  return `${host.toLowerCase()}/${p}`;
}

// 셸 인용: 작은따옴표로 감싸고 안쪽 작은따옴표는 '\'' 로 이스케이프한다(공백·; 가 든 경로도 한 인자로 남는다).
export function shellQuote(v) {
  return `'${String(v).split("'").join("'\\''")}'`;
}

// 클론이 없는 레포가 있을 때 사람에게 보여 줄 다음 행동(RPL-608). 없으면 null.
// CLI 는 스스로 받지 않는다(네트워크·디스크·권한을 사용자 모르게 쓰지 않는다). 주소는 자격 정보를 지우고 낸다.
export function missingCloneGuide(missing, total, root) {
  if (!missing.length) return null;
  return [
    `문서 저장소 클론 없음 (${missing.length}/${total}): ${missing.map(r => r.id).join(", ")}. 이 저장소의 문서는 확인하지 못했다('문서 없음'이 아니다).`,
    "  받는 명령(자동으로 받지 않는다. 사용자 확인 뒤 실행하고, 저장소 접근 권한이 필요하다):",
    ...missing.flatMap(r => [
      ...(r.about ? [`    # ${r.id} — ${r.about}`] : []),
      isAmbiguousRemote(r.remote) || hasSshSecret(r.remote)
        ? `    # ${r.id}: 주소 ${sanitizeUrl(r.remote)}. 저장소 설정의 remote 값에 인증 정보나 git 이 아닌 사용자 이름이 있어 받는 명령을 만들지 않는다.`
        : `    git clone -- ${shellQuote(sanitizeUrl(r.remote))} ${shellQuote(path.join(root, r.id))}`,
    ]),
    `  지금 찾는 위치: ${root}. 이미 다른 곳에 있으면 그 상위 디렉터리를 --root <dir> 또는 환경 변수 OHMYAI_DOCS_ROOT 로 지정한다.`,
  ].join("\n");
}

// show 가 받는 문서 id 모양. show 의 인자 검사와 아래 안내가 같은 규칙을 쓴다(셸 특수문자·공백이 없다).
export const SHOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// 안내할 문서를 고르는 순서와, 유효가 아닐 때 안내에 밝힐 판정.
const HINT_ORDER = [["effective", null], ["partial", "일부 범위만 유효"], ["uncertain", "효력 불확실"], ["draft", "초안"]];

// 결과가 있을 때 본문을 여는 명령을 알린다(RPL-608). 조회만 하고 본문을 읽지 않은 채 답하는 일을 줄인다.
// 유효 판정 문서를 먼저 고르고, 없으면 판정을 함께 밝힌다. 결과의 순서와 판정은 바꾸지 않는다. show 로 열 수 없는 결과면 null.
// 이번 조회와 같은 저장소·초안·오프라인·위치 조건을 붙여 같은 문서가 열리게 한다. 원격 주소는 넣지 않는다.
// rootGiven: --root 나 OHMYAI_DOCS_ROOT 로 위치를 정했는지. 기본 위치와 같아도 붙여야 환경 변수에 따라 다른 클론이 열리지 않는다.
export function showHint(results, opts, root, rootGiven) {
  const [top, note] = HINT_ORDER.map(([g, n]) => [results.find(r => r.eligibility === g), n]).find(([r]) => r) ?? [];
  const command = top && showCommand(top, opts, root, rootGiven);
  if (!command) return null;
  return `본문을 읽어야 근거로 쓸 수 있다(이 목록은 본문이 아니다). ${note ? `유효 판정 문서가 없어 첫 후보(${note})` : "유효 판정 첫 문서"}의 본문 읽기:\n  ${command}`;
}

// 검색어에는 맞지만 기본 유형(DEFAULT_TYPES)이 아니어서 결과에서 빠진 문서를 한 줄로 알린다(RPL-635). 없으면 null.
function hiddenTypeHint(hidden, opts, root, rootGiven) {
  const docs = sortByRelevance(hidden).filter(d => showCommand(d, opts, root, rootGiven));
  if (!docs.length) return null;
  const rest = docs.length > 2 ? ` 외 ${docs.length - 2}건` : "";
  return `검색어에 맞는 ${[...new Set(docs.map(d => d.type))].join("·")} 문서 ${docs.length}건은 기본 조회 유형이 아니라 결과에서 뺐다(참고 기록이며 확정 규칙이 아니다): ${docs.slice(0, 2).map(d => d.id).join(", ")}${rest}. 본문 읽기: ${showCommand(docs[0], opts, root, rootGiven)}`;
}

// 문서 하나를 여는 show 명령. 셸에 그대로 붙여 넣을 수 없는 id·위치면 null.
function showCommand(doc, opts, root, rootGiven) {
  // 제어 문자가 든 위치는 한 줄 명령으로 안전하게 보여 줄 수 없다.
  if (!SHOW_ID_RE.test(doc.id) || /\.md$/i.test(doc.id) || /\p{Cc}/u.test(root)) return null;
  const parts = ["ohmyai knowledge show", doc.id, "--repos", doc.repo];
  if (opts.includeDraft) parts.push("--include-draft");
  if (opts.offline) parts.push("--offline");
  if (rootGiven) parts.push("--root", shellQuote(root));
  parts.push("--format text");
  return parts.join(" ");
}

// doctor 용 읽기 전용 점검: 등록된 docs 레포가 찾는 위치에 받아져 있는지 파일 존재만 본다.
// git·네트워크를 쓰지 않는다. 최신 여부·원격 일치는 resolve 가 판정한다.
export function docsRootReport(env = process.env, cwd = process.cwd()) {
  const repos = loadRepoConfig(env.OHMYAI_KNOWLEDGE_REPO_CONFIG ? path.resolve(cwd, env.OHMYAI_KNOWLEDGE_REPO_CONFIG) : REPO_CONFIG);
  const root = path.resolve(cwd, env.OHMYAI_DOCS_ROOT ?? DEFAULT_ROOT);
  const missing = repos.filter(r => !fs.existsSync(path.join(root, r.id)));
  const notClone = repos.filter(r => !missing.includes(r) && !fs.existsSync(path.join(root, r.id, ".git"))).map(r => r.id);
  return { root, total: repos.length, found: repos.length - missing.length - notClone.length, notClone, guide: missingCloneGuide(missing, repos.length, root) };
}

// 커밋 트리를 임시 디렉터리에 푼다. 작업 트리·export-ignore 와 무관하게 index 의 blob 을 그대로 쓴다.
export function extractTree(clone, sha, tmp, remote, extraEnv = {}) {
  const idx = path.join(tmp, "..index");
  const env = { ...extraEnv, GIT_INDEX_FILE: idx };
  const rt = git(clone, ["read-tree", sha], env);
  if (rt.status !== 0) return { ok: false, error: `read-tree 실패: ${gitError(rt, remote)}` };
  const co = git(clone, ["checkout-index", "-a", "-f", `--prefix=${tmp}${path.sep}`], env);
  fs.rmSync(idx, { force: true });
  if (co.status !== 0) return { ok: false, error: `checkout-index 실패: ${gitError(co, remote)}` };
  // buildManifest 가 git check-ignore 로 .gitignore 를 적용하도록 임시 트리를 git 레포로 만든다.
  const init = git(tmp, ["init", "-q"]);
  if (init.status !== 0) return { ok: false, error: `임시 트리 init 실패: ${gitError(init, remote)}` };
  return { ok: true };
}

// 레포 한 개를 조회한다. 반환: { coverage, warnings, judged: {results, excluded} | null, missingClone?: true }
// inspect(선택): 임시 트리를 지우기 전에 judgeSnapshot 이 부른다. 결과를 내지 않는 레포에서는 부르지 않는다.
export function processRepo(repo, root, opts, keys, inspect = null) {
  const clone = path.join(root, repo.id);
  const ref = `origin/${repo.branch}`;
  const warnings = [];
  const coverage = { state: "ok", manifest_sha: null, fetched: false };
  const stop = (state, message) => {
    coverage.state = state;
    warnings.push({ repo: repo.id, code: state, message });
    return { coverage, warnings, judged: null };
  };

  if (!fs.existsSync(clone)) return { ...stop("unreachable", `클론 없음: ${clone}`), missingClone: true };
  // 클론 경로의 최상위가 그 경로 자체인지 확인한다. 하위 디렉터리면 상위 레포의 origin 을 읽게 되므로 제외한다(fail-closed).
  const top = git(clone, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) return stop("unreachable", gitRunFailure(top) ?? `git 클론이 아님: ${clone}`);
  if (fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(clone)) {
    return stop("unreachable", `클론 경로가 레포 최상위가 아님(상위 레포를 가리킬 수 있어 제외): ${clone}`);
  }

  // fetch 전에 origin 이 config 의 레포인지 확인한다(fail-closed). 다른 레포를 가리키는 클론을 읽지 않는다.
  const origin = git(clone, ["remote", "get-url", "origin"]);
  if (origin.status === null) return stop("unreachable", `origin 조회 실패: ${gitRunFailure(origin)}`);
  if (origin.status !== 0) {
    return stop("remote_mismatch", `origin 조회 실패 (기대: ${sanitizeUrl(repo.remote)} / 실제: 없음). 제외`);
  }
  const actualRemote = origin.stdout.trim();
  if (normalizeRemote(actualRemote) !== normalizeRemote(repo.remote)) {
    return stop("remote_mismatch", `origin 이 config 의 레포와 다르다 (기대: ${sanitizeUrl(repo.remote)} / 실제: ${sanitizeUrl(actualRemote)}). 제외`);
  }

  let fetchErr = null;
  if (!opts.offline) {
    const f = git(clone, ["fetch", "origin", repo.branch]);
    if (f.status === 0) coverage.fetched = true;
    else fetchErr = gitError(f, actualRemote) || `exit ${f.status}`;
  }
  const sha = git(clone, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (sha.status === null) return stop("unreachable", `${ref} 확인 실패: ${gitRunFailure(sha)}`);
  if (sha.status !== 0) return stop("unreachable", `${ref} 없음${fetchErr ? ` (fetch 실패: ${fetchErr})` : ""}`);
  coverage.manifest_sha = sha.stdout.trim();
  if (fetchErr) {
    coverage.state = "stale_clone";
    warnings.push({ repo: repo.id, code: "stale_clone", message: `fetch 실패, 로컬 ${ref}(${coverage.manifest_sha.slice(0, 7)}) 기준. 최신이 아닐 수 있다: ${fetchErr}` });
  } else if (opts.offline) {
    coverage.state = "offline";
    warnings.push({ repo: repo.id, code: "offline", message: `--offline: fetch 없이 로컬 ${ref}(${coverage.manifest_sha.slice(0, 7)}) 기준. 최신이 아닐 수 있다` });
  }
  let tmp;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ohmyai-resolve-"));
  } catch (e) {
    throw new TmpDirError(`임시 폴더를 만들 수 없어 조회하지 못했다 (${e.code ?? e.message}: ${os.tmpdir()}). 쓰기 가능한 TMPDIR 이 필요하다. 결과 없음이 아니다.`);
  }
  try {
    const ex = extractTree(clone, coverage.manifest_sha, tmp, actualRemote);
    if (!ex.ok) return stop("unreachable", ex.error);
    // 판정은 코어가 한다. 임시 트리를 로컬 원천으로 넘기고, 코어가 낸 경고·상태를 레포 id와 함께 옮긴다.
    // opts.ignoreTimeoutMs 는 시험에서만 줄인다. CLI 인자로는 받지 않는다.
    const snap = judgeSnapshot({ repoId: repo.id, ref, source: createSnapshotSource(tmp, { ignoreTimeoutMs: opts.ignoreTimeoutMs }), opts, keys, inspect });
    for (const w of snap.warnings) warnings.push({ repo: repo.id, ...w });
    if (snap.state !== "ok") {
      coverage.state = snap.state;
      return { coverage, warnings, judged: null };
    }
    return { coverage, warnings, judged: snap.judged };
  } catch (e) {
    // 무시 규칙을 확인하지 못한 목록은 쓰지 않는다. 이 저장소만 확인 못 함으로 빼고 나머지는 계속한다.
    if (e instanceof IgnoreCheckError) return stop("unreachable", `${e.message}. 이 저장소의 문서는 확인하지 못했다('문서 없음'이 아니다)`);
    throw e;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function renderText(doc, guide) {
  const lines = [];
  lines.push(`knowledge resolve${doc.query.topic ? ` (topic: ${doc.query.topic})` : ""}`);
  lines.push("coverage:");
  for (const [id, c] of Object.entries(doc.coverage)) {
    const sha = c.manifest_sha ? ` ${c.manifest_sha.slice(0, 7)}` : "";
    lines.push(`  ${id}: ${c.state}${sha}${c.fetched ? "" : " (fetch 안 함)"}`);
  }
  if (guide) lines.push(guide);
  const group = (name, pred) => {
    const items = doc.results.filter(pred);
    lines.push(`${name} (${items.length}):`);
    for (const r of items) {
      const extra = [];
      if (r.title) extra.push(r.title);
      if (r.status_raw !== undefined) extra.push(`문서 상태: ${r.status_raw}`);
      if (r.eligibility === "partial") extra.push(`남은 범위: ${r.effective_scope.join("; ")}`);
      if (r.reason && r.eligibility === "uncertain") extra.push(`사유: ${r.reason}`);
      const mark = r.verified ? "" : " (미확인)";
      // partial 은 대체된 범위가 있으므로 대체 문서를 text 에서도 보여 준다(excluded 줄과 같은 표기).
      const by = r.eligibility === "partial" && r.superseded_by?.length ? ` (대체자: ${r.superseded_by.join(", ")})` : "";
      lines.push(`  ${r.repo} ${r.id}${mark}${extra.length ? ` — ${extra.join(" / ")}` : ""}${by}`);
    }
  };
  group("effective", r => r.eligibility === "effective");
  group("partial", r => r.eligibility === "partial");
  group("uncertain", r => r.eligibility === "uncertain");
  if (doc.query.include.draft) group("draft", r => r.eligibility === "draft");
  lines.push(`excluded (${doc.excluded.length}):`);
  for (const e of doc.excluded) {
    const mark = e.verified ? "" : " (미확인)";
    lines.push(`  ${e.repo} ${e.id}${mark} — ${e.reason}${e.reason === "decision_not_accepted" ? ` (결정 상태: ${e.status_raw})` : ""}${e.superseded_by?.length ? ` (대체자: ${e.superseded_by.join(", ")})` : ""}`);
  }
  lines.push(`warnings (${doc.warnings.length}):`);
  for (const w of doc.warnings) lines.push(`  [${w.repo ?? "-"}] ${w.code}: ${w.message}`);
  lines.push(`note: ${doc.note}`);
  return lines.join("\n");
}

// inReview(선택): DEV 채널의 "검토 중" 확인기(knowledge-in-review.mjs). 없으면 출력이 기존과 바이트 단위로 같다.
export function runKnowledgeResolve(args, { out, err, cwd = process.cwd(), env = process.env, inReview = null }) {
  let opts;
  let repos;
  try {
    opts = parseArgs(args);
    // 테스트 전용 설정 경로 재정의. 검사 자체(remote 일치)는 끄지 않는다.
    repos = loadRepoConfig(env.OHMYAI_KNOWLEDGE_REPO_CONFIG ? path.resolve(cwd, env.OHMYAI_KNOWLEDGE_REPO_CONFIG) : REPO_CONFIG);
  } catch (e) {
    if (e instanceof UsageError) {
      err(`error: ${e.message}`);
      err(USAGE_RESOLVE);
      return 2;
    }
    err(`error: ${e.message}`);
    return 1;
  }
  const known = repos.map(r => r.id);
  if (opts.repos) {
    const bad = opts.repos.filter(id => !known.includes(id));
    if (bad.length) {
      err(`error: 목록에 없는 repo id: ${bad.join(", ")} (등록된 id: ${known.join(", ")})`);
      err(USAGE_RESOLVE);
      return 2;
    }
  }
  const selected = repos.filter(r => !opts.repos || opts.repos.includes(r.id));
  const root = path.resolve(cwd, opts.root ?? env.OHMYAI_DOCS_ROOT ?? DEFAULT_ROOT);
  const keys = keywordsOf(opts.topic);

  const coverage = {};
  const warnings = [];
  const results = [];
  const excluded = [];
  const missing = [];
  const decisions = { results: [], excluded: [] };
  // --types 없이 주제로 찾을 때만 모든 유형을 한 번에 판정하고, 기본 유형이 아닌 문서는 결과에서 떼어 안내에만 쓴다.
  // 같은 판정을 나눠 쓰므로 fetch·트리 풀기가 늘지 않는다. parseArgs 는 --types 가 없으면 DEFAULT_TYPES 를 그대로 넘긴다.
  const splitTypes = opts.types === DEFAULT_TYPES && keys.length > 0;
  const hidden = [];
  for (const repo of selected) {
    let r;
    try {
      r = processRepo(repo, root, splitTypes ? { ...opts, types: TYPES } : opts, keys);
    } catch (e) {
      if (!(e instanceof TmpDirError)) throw e;
      err(`error: ${e.message}`);
      return EXIT_TMP_UNWRITABLE;
    }
    if (splitTypes && r.judged) {
      const shown = d => opts.types.includes(d.type);
      hidden.push(...r.judged.results.filter(d => !shown(d)));
      r.judged = { ...r.judged, results: r.judged.results.filter(shown), excluded: r.judged.excluded.filter(shown) };
    }
    coverage[repo.id] = r.coverage;
    if (r.missingClone) missing.push(repo);
    inReview?.check(repo, root, opts, keys, r);
    warnings.push(...r.warnings);
    if (r.judged) {
      // verified: 이번 실행에서 origin 을 fetch 해 최신 원격과 대조한 결과만 true.
      const verified = r.coverage.state === "ok";
      results.push(...r.judged.results.map(x => ({ ...x, verified })));
      excluded.push(...r.judged.excluded.map(x => ({ ...x, verified })));
      for (const kind of ["results", "excluded"]) decisions[kind].push(...(r.judged.decisions?.[kind] ?? []).map(x => ({ ...x, verified })));
    }
  }

  // 결정 기록 파일의 결정(RPL-683)은 모든 문서 뒤에 붙인다. 기존 문서의 순서는 바뀌지 않는다.
  results.push(...decisions.results);
  excluded.push(...decisions.excluded);

  // --sort relevance 는 --topic 이 있을 때만 의미가 있다. topic 이 없으면 기준이 없으므로 순서를 바꾸지 않는다.
  // 옵션을 주지 않으면 이 줄을 타지 않아 출력이 기존과 바이트 단위로 같다.
  if (opts.sort === "relevance" && keys.length) results.splice(0, results.length, ...sortByRelevance(results));

  const doc = {
    schema_version: 1,
    query: {
      topic: keys.length ? opts.topic : null,
      repos: selected.map(r => r.id),
      types: opts.types,
      include: { draft: opts.includeDraft, partial: !opts.noPartial },
      offline: opts.offline,
    },
    coverage,
    results,
    excluded,
    warnings,
    note: NOTE,
  };
  // 새 필드만 더한다. 기존 필드는 main 판정 그대로다.
  if (inReview) doc.in_review = inReview.report({ withDocuments: opts.includeDraft });
  // JSON stdout 은 기존과 같게 두고 안내는 stderr 로만 낸다(경고 문자열을 비교하는 소비자를 깨지 않는다).
  const guide = missingCloneGuide(missing, selected.length, root);
  // 본문 읽기 안내는 모든 형식에서 stderr 로만 낸다. 출력을 앞부분만 잘라 읽어도 보이도록 결과보다 먼저 낸다.
  const rootGiven = opts.root !== null || env.OHMYAI_DOCS_ROOT !== undefined;
  for (const hint of [showHint(results, opts, root, rootGiven), hiddenTypeHint(hidden, opts, root, rootGiven)]) if (hint) err(hint);
  out(opts.format === "json" ? JSON.stringify(doc, null, 2) : [renderText(doc, guide), ...(inReview ? inReview.resolveLines(doc.in_review) : [])].join("\n"));
  if (guide && opts.format === "json") err(guide);
  return 0;
}
