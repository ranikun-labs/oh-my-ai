// ohmyai lessons: 검수 기록의 Knowledge 교훈 후보를 로컬에 모은다 (RPL-355).
// 안전 경계:
//  - 모델을 부르지 않는다. gh 는 읽기 전용(gh api GET)만 쓰고, 셸을 거치지 않는다(spawnSync 인자 배열).
//  - 기본은 미리보기다. --save 일 때만 저장한다. 정본 문서(review-lessons.md)는 쓰지 않는다. 승격 명령은 없다.
//  - 저장 위치: ${XDG_STATE_HOME:-~/.local/state}/oh-my-ai/lesson-candidates/<owner>__<name>.json (폴더 0700, 파일 0600).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  LessonError,
  applyOutcomes,
  emptyStore,
  extractFromComment,
  parseKnownLessons,
  parseStore,
  serializeStore,
} from "./lesson-candidates.mjs";

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const PR_RE = /^[1-9][0-9]{0,6}$/;
const ID_RE = /^[0-9a-f]{12}$/;
const FILE_RE = /^([A-Za-z0-9-]+)__([A-Za-z0-9][A-Za-z0-9._-]*)\.json$/;
const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const MAX_KNOWN_BYTES = 2 * 1024 * 1024;
const GH_PAGE_SIZE = 100;
const GH_MAX_PAGES = 200;
// 잠금 보유 시간은 밀리초 단위다. 60초가 지난 잠금만 죽은 잠금으로 보고 치운다.
const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 10_000;

const USAGE = [
  "usage:",
  "  ohmyai lessons extract (--input <파일|-> [--repo <owner/name>] | --repo <owner/name> --pr <번호>) [--known <문서>] [--save] [--json]",
  "  ohmyai lessons list [--json]",
  "  ohmyai lessons clear (--id <12자리 id> [--repo <owner/name>] | --all --yes)",
  "기본 extract 는 미리보기다. --save 일 때만 저장한다.",
].join("\n");

const usage = (msg) => new LessonError("usage", msg, 2);

// 옵션 파서. 알 수 없는 옵션, 값 누락, 중복은 사용법 오류(종료 코드 2)다.
function parseArgs(argv, allowed) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith("--")) throw usage(`알 수 없는 인자: ${tok}`);
    let name = tok.slice(2);
    let val;
    const eq = name.indexOf("=");
    if (eq >= 0) {
      val = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    const kind = allowed[name];
    if (!kind) throw usage(`알 수 없는 옵션: --${name}`);
    if (opts[name] !== undefined) throw usage(`중복 옵션: --${name}`);
    if (kind === "bool") {
      if (val !== undefined) throw usage(`--${name} 은 값을 받지 않습니다`);
      opts[name] = true;
      continue;
    }
    if (val === undefined) {
      const next = argv[i + 1];
      if (next === undefined || next === "" || next.startsWith("--")) throw usage(`--${name} 값이 필요합니다`);
      val = next;
      i++;
    }
    if (val === "") throw usage(`--${name} 값이 비어 있습니다`);
    opts[name] = val;
  }
  return opts;
}

export function lessonStoreDir(env = process.env) {
  const base = env.XDG_STATE_HOME ? path.resolve(env.XDG_STATE_HOME) : path.join(os.homedir(), ".local", "state");
  return path.join(base, "oh-my-ai", "lesson-candidates");
}

const repoFile = (dir, repo) => path.join(dir, `${repo.replace("/", "__")}.json`);
const repoFromFileName = (f) => f.slice(0, -".json".length).replace("__", "/");

function listStoreFiles(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  return names.filter((n) => FILE_RE.test(n)).sort();
}

function ensureStoreDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 저장 파일 단위 잠금. 파일 생성(wx)이 원자적이므로 동시 실행이 서로 덮어쓰지 못한다.
// 한계: 60초 넘게 남은 잠금을 치우는 과정에 아주 드문 경쟁이 남는다. 보유 시간이 수 밀리초라 실무상 무시한다.
function withLock(dir, file, fn) {
  ensureStoreDir(dir);
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx", 0o600);
      fs.writeSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lock);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) throw new LessonError("lock-timeout", "다른 실행이 저장 파일을 쓰는 중입니다. 잠시 뒤 다시 실행하세요");
      sleepMs(50);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lock);
    } catch {
      // 이미 없으면 무시한다
    }
  }
}

// 임시 파일에 쓴 뒤 rename 한다. 중간에 죽어도 기존 파일이 깨지지 않는다.
function writeStoreFile(file, text) {
  let st = null;
  try {
    st = fs.lstatSync(file);
  } catch {
    st = null;
  }
  if (st && st.isSymbolicLink()) throw new LessonError("unsafe-path", "저장 경로가 심볼릭 링크라서 쓰지 않습니다");
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // 임시 파일이 없으면 무시한다
    }
    throw e;
  }
}

function readStore(dir, repo) {
  const file = repoFile(dir, repo);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { store: emptyStore(repo), text: null };
    throw e;
  }
  return { store: parseStore(text, repo), text };
}

// gh api 로 PR 코멘트를 100개씩 끝까지 읽는다. 읽기 전용이다.
export function fetchPrComments(repo, pr) {
  const all = [];
  for (let page = 1; page <= GH_MAX_PAGES; page++) {
    const r = spawnSync(
      "gh",
      ["api", "--method", "GET", `repos/${repo}/issues/${pr}/comments?per_page=${GH_PAGE_SIZE}&page=${page}`],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000, windowsHide: true },
    );
    if (r.error || r.status !== 0) throw new LessonError("gh-failed", `gh api 호출 실패 (종료 코드 ${r.status ?? "없음"})`);
    let arr;
    try {
      arr = JSON.parse(r.stdout);
    } catch {
      throw new LessonError("gh-bad-output", "gh api 응답을 JSON으로 읽지 못했습니다");
    }
    if (!Array.isArray(arr)) throw new LessonError("gh-bad-output", "gh api 응답이 배열이 아닙니다");
    all.push(...arr);
    if (arr.length < GH_PAGE_SIZE) return all;
  }
  throw new LessonError("gh-page-limit", "코멘트 페이지 수가 상한을 넘어 멈춤");
}

function readInputComments(input) {
  let text;
  try {
    text = fs.readFileSync(input === "-" ? 0 : path.resolve(input), "utf8");
  } catch {
    throw new LessonError("bad-input", "입력 파일을 읽지 못했습니다");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES) throw new LessonError("bad-input", "입력이 너무 큽니다");
  let arr;
  try {
    arr = JSON.parse(text);
  } catch {
    throw new LessonError("bad-input", "입력이 JSON 배열이 아닙니다");
  }
  if (!Array.isArray(arr)) throw new LessonError("bad-input", "입력이 JSON 배열이 아닙니다");
  return arr;
}

function readKnown(file) {
  const p = path.resolve(file);
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    throw new LessonError("bad-known", "--known 문서를 찾지 못했습니다");
  }
  if (!st.isFile() || st.size > MAX_KNOWN_BYTES) throw new LessonError("bad-known", "--known 은 2MB 이하 파일이어야 합니다");
  return parseKnownLessons(fs.readFileSync(p, "utf8"));
}

const repoOfItem = (c) => (typeof c.repo === "string" && c.repo.includes("/") ? c.repo : null);

// 입력 코멘트를 저장소별 분류 결과로 묶는다. 검증 실패 항목은 malformed 로 남긴다.
function classifyAll(comments, opts) {
  const groups = new Map();
  let skipped = 0;
  const push = (key, list) => {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(...list);
  };
  for (const c of comments) {
    if (!c || typeof c !== "object") {
      skipped++;
      continue;
    }
    const repo = opts.input !== undefined ? repoOfItem(c) ?? opts.repo ?? null : opts.repo;
    const prRaw = opts.input !== undefined ? c.pr ?? opts.pr : opts.pr;
    const prStr = prRaw === undefined || prRaw === null ? "" : String(prRaw);
    const pr = PR_RE.test(prStr) ? Number(prStr) : null;
    if (repo !== null && !REPO_RE.test(repo)) {
      push(null, [{ class: "excluded", reason: "malformed", detail: "bad-repo", comment_id: Number(c.id) || null }]);
      continue;
    }
    if (repo === null || pr === null) {
      // 검수 기록인지 먼저 본다. 기록이 아니면 개수만 센다.
      const probe = extractFromComment(c, { repo: "x/y", pr: 1 });
      if (probe.skipped) {
        skipped++;
        continue;
      }
      push(null, [{ class: "excluded", reason: "malformed", detail: repo === null ? "no-repo" : "no-pr", comment_id: Number(c.id) || null }]);
      continue;
    }
    const r = extractFromComment(c, { repo, pr });
    if (r.skipped) {
      skipped++;
      continue;
    }
    push(repo, r.outcomes);
  }
  return { groups, skipped };
}

const RESULT_LABEL = {
  new: "신규 후보",
  merged: "기존 후보에 출처 추가",
  already: "이미 기록된 출처",
  "duplicate-known": "기존 문서와 중복(저장 안 함)",
};

function outcomeLine(r) {
  const o = r.o;
  const cid = o.comment_id ?? "없음";
  if (o.class === "candidate" || o.class === "hold") {
    const tag = o.class === "hold" ? "보류(hold)" : "후보(candidate)";
    const id = r.id ?? "-";
    return `- ${tag} ${id} ${o.summary} · ${RESULT_LABEL[r.result]} · PR #${o.pr} 코멘트 ${cid}`;
  }
  if (o.class === "excluded") {
    // 비밀·주입은 원문 없이 종류와 코멘트 id 만 낸다.
    const detail = o.detail ? ` (${o.detail})` : "";
    return `- 제외: ${o.reason}${detail} · 코멘트 ${cid}`;
  }
  return null;
}

function countsOf(results) {
  const c = { candidate: 0, hold: 0, duplicate: 0, none: 0, excluded: 0 };
  for (const r of results) {
    const o = r.o;
    if (o.class === "none") c.none++;
    else if (o.class === "excluded") c.excluded++;
    else if (r.result === "duplicate-known" || r.result === "already" || r.result === "merged") c.duplicate++;
    else if (o.class === "hold") c.hold++;
    else c.candidate++;
  }
  return c;
}

function jsonItem(r) {
  const o = r.o;
  const item = { comment_id: o.comment_id ?? null, class: o.class, reason: o.reason ?? null, detail: o.detail ?? null, result: r.result, id: r.id ?? null };
  if (o.class === "candidate" || o.class === "hold") {
    item.pr = o.pr;
    item.summary = o.summary;
    item.status = o.class;
    item.scope = o.scope;
    item.recheck = o.recheck;
    item.evidence = o.evidence;
  }
  if (o.author_unverified) item.author_unverified = true;
  return item;
}

function cmdExtract(argv, io) {
  const o = parseArgs(argv, { input: "value", repo: "value", pr: "value", known: "value", save: "bool", json: "bool" });
  if (o.input !== undefined && o.pr !== undefined) throw usage("--input 과 --pr 은 함께 쓸 수 없습니다");
  if (o.input === undefined && (o.repo === undefined || o.pr === undefined)) throw usage("--input 또는 --repo 와 --pr 이 필요합니다");
  if (o.repo !== undefined && !REPO_RE.test(o.repo)) throw usage("--repo 형식은 owner/name 입니다");
  if (o.pr !== undefined && !PR_RE.test(o.pr)) throw usage("--pr 은 양의 정수입니다");
  const known = o.known !== undefined ? readKnown(o.known) : [];
  const comments = o.input !== undefined ? readInputComments(o.input) : fetchPrComments(o.repo, o.pr);
  const { groups, skipped } = classifyAll(comments, o);
  const dir = lessonStoreDir();
  const repos = [];
  const unassigned = groups.get(null) || [];
  for (const [repo, outcomes] of groups) {
    if (repo === null) continue;
    let applied;
    let wrote = null;
    if (o.save) {
      withLock(dir, repoFile(dir, repo), () => {
        const { store, text: prev } = readStore(dir, repo);
        applied = applyOutcomes(store, outcomes, { known });
        const next = serializeStore(applied.store);
        if (applied.store.candidates.length === 0 && prev === null) return;
        if (next !== prev) {
          writeStoreFile(repoFile(dir, repo), next);
          wrote = repoFile(dir, repo);
        }
      });
    } else {
      const { store } = readStore(dir, repo);
      applied = applyOutcomes(store, outcomes, { known });
    }
    repos.push({ repo, results: applied.results, file: wrote, counts: countsOf(applied.results) });
  }
  const allRows = [
    ...repos.flatMap((r) => r.results.map((x) => ({ repo: r.repo, r: x }))),
    ...unassigned.map((o) => ({ repo: null, r: { o, result: null, id: null } })),
  ];
  if (o.json) {
    io.out(
      JSON.stringify(
        {
          mode: o.save ? "save" : "preview",
          skipped_non_review: skipped,
          repos: repos.map((r) => ({ repo: r.repo, counts: r.counts, saved_file: r.file, items: r.results.map(jsonItem) })),
          unassigned: unassigned.map((x) => jsonItem({ o: x, result: null, id: null })),
        },
        null,
        2,
      ),
    );
    return 0;
  }
  io.out(o.save ? "[저장 모드]" : "[미리보기] 저장하지 않았습니다. 저장하려면 --save 를 붙이세요.");
  io.out(`검수 기록이 아닌 코멘트 건너뜀: ${skipped}건`);
  for (const r of repos) {
    const c = r.counts;
    io.out(`${r.repo}: 후보 ${c.candidate} · 보류 ${c.hold} · 중복 ${c.duplicate} · 없음 ${c.none} · 제외 ${c.excluded}`);
    if (r.file) io.out(`  저장: ${r.file}`);
  }
  for (const row of allRows) {
    const line = outcomeLine(row.r);
    if (line) io.out(row.repo === null ? `${line} · 저장소 미확인` : line);
  }
  return 0;
}

function cmdList(argv, io) {
  const o = parseArgs(argv, { json: "bool" });
  const dir = lessonStoreDir();
  const rows = [];
  for (const f of listStoreFiles(dir)) {
    const repo = repoFromFileName(f);
    const { store } = readStore(dir, repo);
    for (const c of store.candidates) {
      rows.push({ id: c.id, repo, status: c.status, sources: c.sources.length, summary: c.summary, scope: c.scope, recheck: c.recheck });
    }
  }
  rows.sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (o.json) {
    io.out(JSON.stringify({ dir, count: rows.length, candidates: rows }, null, 2));
    return 0;
  }
  if (rows.length === 0) {
    io.out(`저장된 후보가 없습니다. (위치: ${dir})`);
    return 0;
  }
  io.out(`후보 ${rows.length}건 (위치: ${dir})`);
  for (const r of rows) io.out(`- ${r.id} [${r.status}] ${r.repo} · 출처 ${r.sources}건 · ${r.summary}`);
  return 0;
}

function cmdClear(argv, io) {
  const o = parseArgs(argv, { id: "value", repo: "value", all: "bool", yes: "bool" });
  const dir = lessonStoreDir();
  if (o.repo !== undefined && !REPO_RE.test(o.repo)) throw usage("--repo 형식은 owner/name 입니다");
  if (o.all) {
    if (o.id !== undefined || o.repo !== undefined) throw usage("--all 은 --id·--repo 와 함께 쓸 수 없습니다");
    if (!o.yes) throw usage("전체 삭제는 --all --yes 를 함께 써야 합니다");
    let n = 0;
    for (const f of listStoreFiles(dir)) {
      withLock(dir, path.join(dir, f), () => {
        fs.unlinkSync(path.join(dir, f));
      });
      n++;
    }
    io.out(`전체 삭제: 저장 파일 ${n}개`);
    return 0;
  }
  if (o.id === undefined) throw usage("--id 또는 --all --yes 가 필요합니다");
  if (!ID_RE.test(o.id)) throw usage("--id 는 12자리 소문자 16진수입니다");
  const files = listStoreFiles(dir).filter((f) => o.repo === undefined || repoFromFileName(f) === o.repo);
  const hits = [];
  for (const f of files) {
    const repo = repoFromFileName(f);
    const { store } = readStore(dir, repo);
    if (store.candidates.some((c) => c.id === o.id)) hits.push(repo);
  }
  if (hits.length === 0) throw new LessonError("not-found", "해당 id의 후보가 없습니다");
  if (hits.length > 1) throw new LessonError("ambiguous", "여러 저장소에 같은 id가 있습니다. --repo 로 고르세요", 2);
  const repo = hits[0];
  const file = repoFile(dir, repo);
  withLock(dir, file, () => {
    const { store } = readStore(dir, repo);
    const next = { ...store, candidates: store.candidates.filter((c) => c.id !== o.id) };
    writeStoreFile(file, serializeStore(next));
  });
  io.out(`삭제: ${o.id} (${repo})`);
  return 0;
}

// 진입점. 반환값은 종료 코드다.
export function runLessons(args, io) {
  const [sub, ...rest] = args;
  try {
    if (sub === undefined) {
      io.err(USAGE);
      return 2;
    }
    if (sub === "help" || sub === "--help" || sub === "-h") {
      io.out(USAGE);
      return 0;
    }
    if (sub === "extract") return cmdExtract(rest, io);
    if (sub === "list") return cmdList(rest, io);
    if (sub === "clear") return cmdClear(rest, io);
    throw usage(`알 수 없는 하위 명령: ${sub}`);
  } catch (e) {
    if (e instanceof LessonError) {
      io.err(`lessons: ${e.message}`);
      return e.exitCode;
    }
    io.err(`lessons: 내부 오류 (${e && e.code ? e.code : "unknown"})`);
    return 1;
  }
}
