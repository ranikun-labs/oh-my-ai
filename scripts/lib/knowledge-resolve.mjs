// RPL-319 Context Resolver (ADR-0009): 작업 주제에 맞는 "현재 유효한" docs 문서만 고른다.
// 개발 하네스 전용 도구다. 제품 Retrieval 의 corpus 선택이 아니다.
//
// 입력: 등록된 docs 레포 4개(config/knowledge-repos.json)의 origin/<branch> 커밋 트리.
// 로컬 작업 트리는 읽지 않는다. 커밋 트리를 임시 디렉터리에 풀어 manifest 를 재생성하고,
// 커밋된 knowledge-manifest.json 과 다르면(drift) 그 레포는 제외한다(fail-closed).
// 판정은 manifest 필드만 쓴다(superseded_scope·remaining_valid_scope·*_notes 포함, RPL-318).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MANIFEST_FILE, TYPES, buildManifest, serializeManifest } from "./knowledge.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_CONFIG = path.resolve(here, "..", "..", "config", "knowledge-repos.json");
// 기본 docs 루트 = oh-my-ai 레포 루트의 부모 디렉터리.
const DEFAULT_ROOT = path.resolve(here, "..", "..", "..");
const NOTE = "결과 없음 ≠ 문서 없음. coverage.state가 ok가 아닌 레포 중 drift·structure_error·manifest_missing·unreachable·remote_mismatch는 결과에서 빠졌고, offline·stale_clone 레포 결과는 최신 원격과 대조되지 않았다(verified=false).";
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const DEFAULT_TYPES = ["spec", "adr", "decision"];

export const USAGE_RESOLVE = "usage: ohmyai knowledge resolve [--repos a,b] [--topic \"text\"] [--include-draft] [--no-partial] [--types spec,adr,decision] [--offline] [--root <dir>] [--format json|text]";

class UsageError extends Error {}

export function loadRepoConfig(file = REPO_CONFIG) {
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(data.repos) || data.repos.length === 0) throw new Error(`${file}: repos 배열이 비어 있다`);
  const seen = new Set();
  for (const r of data.repos) {
    if (!r || typeof r.id !== "string" || !ID_RE.test(r.id)) throw new Error(`${file}: 잘못된 repo id ${JSON.stringify(r?.id)}`);
    if (seen.has(r.id)) throw new Error(`${file}: repo id 중복 ${r.id}`);
    if (typeof r.branch !== "string" || !BRANCH_RE.test(r.branch) || r.branch.includes("..")) throw new Error(`${file}: ${r.id} branch 값이 잘못됐다`);
    if (typeof r.remote !== "string" || !r.remote) throw new Error(`${file}: ${r.id} remote 값이 없다`);
    seen.add(r.id);
  }
  return data.repos;
}

function parseArgs(args) {
  const o = { repos: null, topic: null, includeDraft: false, noPartial: false, types: DEFAULT_TYPES, offline: false, root: null, format: "json" };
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
  return o;
}

function git(cwd, args, env) {
  const cleanEnv = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete cleanEnv[k];
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 120000, env: { ...cleanEnv, ...env } });
}

const firstLine = s => String(s ?? "").split("\n").find(Boolean) ?? "";

// 원격 주소를 비교용으로 정규화한다. 프로토콜(https/ssh/git@)·끝 `.git`·`/`·대소문자·쿼리는 무시하고
// host/path 만 본다. 사용자정보(토큰 포함)는 host 앞 부분이라 버려진다. 로컬 경로는 host 가 빈 값이다.
export function normalizeRemote(raw) {
  const s = String(raw ?? "").trim();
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
  p = p.replace(/[?#].*$/, "").toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "").replace(/^\/+/, "");
  return `${host.toLowerCase()}/${p}`;
}

// 로그·경고에 남기기 전에 사용자정보(토큰·비밀번호)와 쿼리를 지운다.
export function sanitizeUrl(raw) {
  return String(raw ?? "").trim()
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1")
    .replace(/[?#].*$/, "");
}

// git stderr 같은 자유 문장 안의 URL 에서 사용자정보와 쿼리를 지운다(문장 중간 URL 도 대상).
export function redactText(raw) {
  return String(raw ?? "")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^@\s/'"]*@/gi, "$1")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s'"?#]*)[?#][^\s'"]*/gi, "$1");
}

function readTitle(text) {
  const m = /^#\s+(.+?)\s*$/m.exec(text);
  return m ? m[1] : null;
}

// 커밋 트리를 임시 디렉터리에 푼다. 작업 트리·export-ignore 와 무관하게 index 의 blob 을 그대로 쓴다.
function extractTree(clone, sha, tmp) {
  const idx = path.join(tmp, "..index");
  const env = { GIT_INDEX_FILE: idx };
  const rt = git(clone, ["read-tree", sha], env);
  if (rt.status !== 0) return { ok: false, error: `read-tree 실패: ${firstLine(rt.stderr)}` };
  const co = git(clone, ["checkout-index", "-a", "-f", `--prefix=${tmp}${path.sep}`], env);
  fs.rmSync(idx, { force: true });
  if (co.status !== 0) return { ok: false, error: `checkout-index 실패: ${firstLine(co.stderr)}` };
  // buildManifest 가 git check-ignore 로 .gitignore 를 적용하도록 임시 트리를 git 레포로 만든다.
  const init = git(tmp, ["init", "-q"]);
  if (init.status !== 0) return { ok: false, error: `임시 트리 init 실패: ${firstLine(init.stderr)}` };
  return { ok: true };
}

// supersedes 간선으로 자기 자신에 닿는 문서 id 집합(순환).
function cyclicIds(docs, byId) {
  const out = new Set();
  for (const d of docs) {
    const seen = new Set();
    const stack = [...d.supersedes];
    while (stack.length) {
      const t = stack.pop();
      if (t === d.id) {
        out.add(d.id);
        break;
      }
      if (seen.has(t) || !byId.has(t)) continue;
      seen.add(t);
      stack.push(...byId.get(t).supersedes);
    }
  }
  return out;
}

// 대체 표기의 부분 여부(규칙 10): X.superseded_by_notes[대체자] 또는 대체자.supersedes_notes[X] 가 "partial" 로 시작.
function partialNoteOf(doc, sid, byId) {
  const own = doc.superseded_by_notes?.[sid];
  if (own && /^partial/i.test(own)) return own;
  const other = byId.get(sid)?.supersedes_notes?.[doc.id];
  if (other && /^partial/i.test(other)) return other;
  return null;
}

// §3.4 선택 규칙 1~11을 위에서 아래로 첫 일치로 판정한다.
// 반환: { eligibility: effective|partial|uncertain|draft|excluded, reason, effective_scope, evidence }
export function judge(doc, byId, cyclic) {
  const sb = doc.superseded_by ?? [];
  const remaining = doc.remaining_valid_scope;
  const hasScopeField = doc.superseded_scope !== undefined || remaining !== undefined;
  const remainingNonEmpty = Array.isArray(remaining) && remaining.length > 0;
  const evidence = { superseded_by: sb, superseded_scope: doc.superseded_scope ?? null, remaining_valid_scope: remaining ?? null };

  if (cyclic.has(doc.id)) return { eligibility: "uncertain", reason: "cycle", evidence };
  if (doc.status === "deprecated") return { eligibility: "excluded", reason: "deprecated", evidence };
  if (doc.status === "superseded") return { eligibility: "excluded", reason: "superseded_status", evidence };
  if (doc.status == null) return { eligibility: "uncertain", reason: "unmapped_status", evidence };
  if (doc.status === "draft") return { eligibility: "draft", reason: "draft", evidence };
  if (sb.length === 0) return { eligibility: "effective", reason: null, evidence };
  if (sb.length >= 2) return { eligibility: "uncertain", reason: "multiple_superseders", evidence };

  const note = partialNoteOf(doc, sb[0], byId);
  evidence.partial_note = note;
  if (!hasScopeField) return { eligibility: "excluded", reason: "superseded_unscoped", evidence };
  if (!remainingNonEmpty) {
    if (note) return { eligibility: "uncertain", reason: "scope_field_conflict", evidence };
    return { eligibility: "excluded", reason: "superseded_full", evidence };
  }
  return { eligibility: "partial", reason: null, effective_scope: remaining, evidence };
}

function keywordsOf(topic) {
  return (topic ?? "").split(/[\s,]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
}

// 키워드 대소문자 무시 부분 일치. 대상: id, path, 제목, 범위 항목.
function matchTopic(doc, keys) {
  const fields = [doc.id, doc.path, doc.title ?? "", ...(doc.superseded_scope ?? []), ...(doc.remaining_valid_scope ?? [])].map(f => String(f).toLowerCase());
  return keys.filter(k => fields.some(f => f.includes(k)));
}

// 한 레포의 문서 목록을 판정한다. 그래프(대체 관계)는 타입 필터와 무관하게 전체 문서로 만든다.
function judgeRepo(repoId, docs, opts, keys) {
  const byId = new Map(docs.map(d => [d.id, d]));
  const cyclic = cyclicIds(docs, byId);
  const results = [];
  const excluded = [];
  for (const d of docs) {
    if (!opts.types.includes(d.type)) continue;
    const matched = keys.length ? matchTopic(d, keys) : [];
    if (keys.length && matched.length === 0) continue;
    const j = judge(d, byId, cyclic);
    const base = { repo: repoId, id: d.id, path: d.path, type: d.type, title: d.title ?? null, status: d.status, ...(d.status_raw !== undefined ? { status_raw: d.status_raw } : {}) };
    let eligibility = j.eligibility;
    let reason = j.reason;
    if (eligibility === "draft" && !opts.includeDraft) {
      eligibility = "excluded";
      reason = "draft_hidden";
    }
    if (eligibility === "partial" && opts.noPartial) {
      eligibility = "excluded";
      reason = "partial_hidden";
    }
    if (eligibility === "excluded") {
      excluded.push({ ...base, reason, superseded_by: d.superseded_by, evidence: j.evidence });
    } else {
      results.push({ ...base, eligibility, ...(reason ? { reason } : {}), effective_scope: j.effective_scope ?? null, superseded_by: d.superseded_by, matched });
    }
  }
  return { results, excluded };
}

// 레포 한 개를 조회한다. 반환: { coverage, warnings, judged: {results, excluded} | null }
function processRepo(repo, root, opts, keys) {
  const clone = path.join(root, repo.id);
  const ref = `origin/${repo.branch}`;
  const warnings = [];
  const coverage = { state: "ok", manifest_sha: null, fetched: false };
  const stop = (state, message) => {
    coverage.state = state;
    warnings.push({ repo: repo.id, code: state, message });
    return { coverage, warnings, judged: null };
  };

  if (!fs.existsSync(clone)) return stop("unreachable", `클론 없음: ${clone}`);
  // 클론 경로의 최상위가 그 경로 자체인지 확인한다. 하위 디렉터리면 상위 레포의 origin 을 읽게 되므로 제외한다(fail-closed).
  const top = git(clone, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) return stop("unreachable", `git 클론이 아님: ${clone}`);
  if (fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(clone)) {
    return stop("unreachable", `클론 경로가 레포 최상위가 아님(상위 레포를 가리킬 수 있어 제외): ${clone}`);
  }

  // fetch 전에 origin 이 config 의 레포인지 확인한다(fail-closed). 다른 레포를 가리키는 클론을 읽지 않는다.
  const origin = git(clone, ["remote", "get-url", "origin"]);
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
    else fetchErr = redactText(firstLine(f.stderr)) || `exit ${f.status}`;
  }
  const sha = git(clone, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (sha.status !== 0) return stop("unreachable", `${ref} 없음${fetchErr ? ` (fetch 실패: ${fetchErr})` : ""}`);
  coverage.manifest_sha = sha.stdout.trim();
  if (fetchErr) {
    coverage.state = "stale_clone";
    warnings.push({ repo: repo.id, code: "stale_clone", message: `fetch 실패, 로컬 ${ref}(${coverage.manifest_sha.slice(0, 7)}) 기준. 최신이 아닐 수 있다: ${fetchErr}` });
  } else if (opts.offline) {
    coverage.state = "offline";
    warnings.push({ repo: repo.id, code: "offline", message: `--offline: fetch 없이 로컬 ${ref}(${coverage.manifest_sha.slice(0, 7)}) 기준. 최신이 아닐 수 있다` });
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ohmyai-resolve-"));
  try {
    const ex = extractTree(clone, coverage.manifest_sha, tmp);
    if (!ex.ok) return stop("unreachable", ex.error);

    const manifestPath = path.join(tmp, MANIFEST_FILE);
    if (!fs.existsSync(manifestPath)) return stop("manifest_missing", `${MANIFEST_FILE} 없음 (${ref})`);
    const committed = fs.readFileSync(manifestPath, "utf8");

    const built = buildManifest(tmp);
    for (const w of built.warnings) warnings.push({ repo: repo.id, code: "manifest_warning", message: w });
    if (built.errors.length > 0) {
      return stop("structure_error", `manifest 구조 오류 ${built.errors.length}건 (제외): ${built.errors[0]}`);
    }
    if (serializeManifest(built.manifest) !== committed) {
      return stop("drift", `${MANIFEST_FILE} 이 ${ref} 원본과 다르다 (제외). 생성: ohmyai knowledge manifest <docs-repo> --apply`);
    }

    const docs = [];
    for (const d of built.manifest.documents) {
      const abs = path.join(tmp, d.path);
      if (!fs.existsSync(abs)) {
        warnings.push({ repo: repo.id, code: "doc_missing", message: `${d.id}: ${d.path} 파일 없음 (제외)` });
        continue;
      }
      docs.push({ ...d, title: readTitle(fs.readFileSync(abs, "utf8")) });
    }
    // doc_missing 문서는 판정 대상에서만 빠진다. 대체 그래프는 나머지로 만든다.
    return { coverage, warnings, judged: judgeRepo(repo.id, docs, opts, keys) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function renderText(doc) {
  const lines = [];
  lines.push(`knowledge resolve${doc.query.topic ? ` (topic: ${doc.query.topic})` : ""}`);
  lines.push("coverage:");
  for (const [id, c] of Object.entries(doc.coverage)) {
    const sha = c.manifest_sha ? ` ${c.manifest_sha.slice(0, 7)}` : "";
    lines.push(`  ${id}: ${c.state}${sha}${c.fetched ? "" : " (fetch 안 함)"}`);
  }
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
      lines.push(`  ${r.repo} ${r.id}${mark}${extra.length ? ` — ${extra.join(" / ")}` : ""}`);
    }
  };
  group("effective", r => r.eligibility === "effective");
  group("partial", r => r.eligibility === "partial");
  group("uncertain", r => r.eligibility === "uncertain");
  if (doc.query.include.draft) group("draft", r => r.eligibility === "draft");
  lines.push(`excluded (${doc.excluded.length}):`);
  for (const e of doc.excluded) {
    const mark = e.verified ? "" : " (미확인)";
    lines.push(`  ${e.repo} ${e.id}${mark} — ${e.reason}${e.superseded_by?.length ? ` (대체자: ${e.superseded_by.join(", ")})` : ""}`);
  }
  lines.push(`warnings (${doc.warnings.length}):`);
  for (const w of doc.warnings) lines.push(`  [${w.repo ?? "-"}] ${w.code}: ${w.message}`);
  lines.push(`note: ${doc.note}`);
  return lines.join("\n");
}

export function runKnowledgeResolve(args, { out, err, cwd = process.cwd(), env = process.env }) {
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
  for (const repo of selected) {
    const r = processRepo(repo, root, opts, keys);
    coverage[repo.id] = r.coverage;
    warnings.push(...r.warnings);
    if (r.judged) {
      // verified: 이번 실행에서 origin 을 fetch 해 최신 원격과 대조한 결과만 true.
      const verified = r.coverage.state === "ok";
      results.push(...r.judged.results.map(x => ({ ...x, verified })));
      excluded.push(...r.judged.excluded.map(x => ({ ...x, verified })));
    }
  }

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
  out(opts.format === "json" ? JSON.stringify(doc, null, 2) : renderText(doc));
  return 0;
}
