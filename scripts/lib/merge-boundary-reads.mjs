#!/usr/bin/env node
// RPL-533 Delta N-3: 병합 가드의 GitHub 읽기(PR 상세·main 끝·파일 목록·코멘트·체크)를 이 자식 프로세스에서 동시에 수행한다.
// 동기 부모(merge-boundary.mjs prefetchMergeFacts)가 execFileSync 로 한 번 부르고, 결과 JSON 을 stdout 으로 돌려준다.
// 읽기 전용(gh api GET)만 쓴다. 필수 항목(PR 상세·main·비교·파일)이 하나라도 실패하면 ok:false 이다.
// 코멘트·체크는 실패해도 필수 실패로 치지 않는다(부모가 없는 값으로 두고 기존 읽기 경로에서 다시 읽어 fail-closed 판정한다).
// 인자: <repo owner/name> <PR 번호> <HEAD 전체 SHA> <남은 예산 ms>
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";

const PAGE_LIMIT = 100;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/;

// RPL-612: main 끝 조회 규칙(두 읽기 경로 공용). ref 단건 조회의 404 는 "없음"과 "권한 없음"이 같은 모양이라 근거로 쓰지 않는다.
// matching-refs 는 이름 앞부분이 같은 ref 를 200 으로 돌려주므로, 성공한 빈 목록만 main 없음의 근거가 된다.
export const mainRefEndpoint = (repo) => `repos/${repo}/git/matching-refs/heads/main`;
// 반환: main 끝 SHA, 또는 main 이 확실히 없으면 null. 판단이 애매하면 throw 한다(호출자는 조회 실패로 거부한다).
export function parseMainTip(text) {
  const refs = JSON.parse(text);
  if (!Array.isArray(refs)) throw new Error("main ref 응답 형식 오류");
  if (refs.length === 0) return null;
  const exact = refs.filter((r) => r?.ref === "refs/heads/main");
  // main-x 처럼 앞부분만 같은 브랜치만 있으면 없음으로 단정하지 않는다(fail-closed).
  if (exact.length !== 1) throw new Error("main ref 를 하나로 확정하지 못함");
  const sha = exact[0].object?.sha;
  if (typeof sha !== "string" || !SHA_RE.test(sha)) throw new Error("main ref SHA 형식 오류");
  return sha;
}

// RPL-629: 에픽 브랜치 이름은 이 형식만 받는다. 코드 고정이며 정책 파일로 넓힐 수 없다(승격 이름은 이 형식에 들어갈 수 없다).
export const EPIC_NAME_RE = /^epic\/RPL-[1-9][0-9]*-[a-z0-9]+(?:-[a-z0-9]+)*$/;
// 에픽이 정기적으로 받아 오는 통합 브랜치. 에픽 동기화(merge commit) 판정의 기준이다.
export const EPIC_SYNC_SOURCE = "dev";
// 브랜치는 완전한 이름으로 비교한다(같은 이름의 태그와 섞이지 않게).
const branchRef = (name) => encodeURIComponent(`refs/heads/${name}`);
const SOURCE_REF = branchRef(EPIC_SYNC_SOURCE);
const COMPARE_PAGE = 100;
const COMPARE_MAX_PAGES = 10;

const COMPARE_FILES_LIMIT = 300; // compare 응답의 files 상한. 이 수에 닿으면 잘렸을 수 있다.
const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const MOVED_FILE_MIN_LINES = 10; // 경로가 다른 새 파일은 이보다 짧으면 흔한 내용일 수 있어 같은 작업으로 보지 않는다.
// PR 파일 목록의 열: 이름, 이전 이름, blob SHA, 상태. 훅과 pr-finish 가 같은 값을 쓴다.
export const PR_FILES_JQ = '.[] | [.filename, (.previous_filename // ""), (.sha // ""), (.status // "")] | @tsv';

// dev 에 아직 없는 커밋(SHA, 원저작 정보)과 dev 대비 변경 파일. 커밋 개수가 맞지 않거나 너무 많으면 throw 한다(호출자는 판정 불가로 거부한다).
async function unmergedWork(gh, repo, to) {
  const jq = "{total: .total_commits, commits: [.commits[] | {sha, by: .commit.author.email, at: .commit.author.date}], files: (if .files then [.files[] | {path: ([.filename] | @tsv), blob: .sha, status, additions, changes}] else null end)}";
  const page = async (n) => JSON.parse(await gh([`repos/${repo}/compare/${SOURCE_REF}...${to}?per_page=${COMPARE_PAGE}&page=${n}`, "--jq", jq]));
  const first = await page(1);
  if (!Number.isInteger(first?.total) || first.total < 0 || first.total > COMPARE_PAGE * COMPARE_MAX_PAGES) throw new Error("비교 응답 형식 오류 또는 상한 초과");
  const rest = await Promise.all(Array.from({ length: Math.max(0, Math.ceil(first.total / COMPARE_PAGE) - 1) }, (_, i) => page(i + 2)));
  const commits = [first, ...rest].flatMap((r) => r.commits);
  if (commits.some((c) => !SHA_RE.test(c?.sha ?? "") || !c.by || !c.at)) throw new Error("비교 커밋 형식 오류");
  const shas = new Set(commits.map((c) => c.sha));
  if (shas.size !== first.total) throw new Error("비교 커밋 목록이 완전하지 않음");
  return { shas, authored: new Set(commits.map((c) => `${c.by} ${c.at}`)), files: first.files };
}

// Owner 확인으로 등록된 에픽마다, dev 에 아직 없는 에픽 커밋이 head 에 들어 있는지 읽는다(브랜치 이름이 아니라 커밋 이력으로 판정).
// 공통 조상 하나가 아니라 "dev 에 없는 커밋" 두 목록을 비교한다. 양쪽이 dev 를 따로 병합하면 공통 조상이 여러 개라 하나만으로는 놓칠 수 있다.
// 커밋 SHA 와 원저작 정보(author 이메일·시각) 중 하나가 같으면 같은 커밋으로 본다.
// 값: { state: "read", contains, files }(files 는 내용 판정용, applyEpicContent 가 쓴다) | { state: "missing" }(브랜치 없음 확인) | null(읽기 실패).
export async function readEpicHistory(gh, repo, head, epics) {
  if (epics.length === 0) return {};
  const headWork = unmergedWork(gh, repo, head).catch(() => null);
  const one = async (epic) => {
    try {
      const [refs, work, mine] = await Promise.all([
        Promise.resolve(gh([`repos/${repo}/git/matching-refs/heads/${epic}`])).then((t) => JSON.parse(t)),
        unmergedWork(gh, repo, branchRef(epic)).catch(() => null),
        headWork,
      ]);
      if (!Array.isArray(refs)) return null;
      if (!refs.some((r) => r?.ref === `refs/heads/${epic}`)) return { state: "missing" };
      if (!work || !mine) return null;
      const contains = [...work.shas].some((v) => mine.shas.has(v)) || [...work.authored].some((v) => mine.authored.has(v));
      return { state: "read", contains, files: work.files };
    } catch {
      return null;
    }
  };
  return Object.fromEntries(await Promise.all(epics.map(async (epic) => [epic, await one(epic)])));
}

// 이력 사실에 변경 내용 판정을 더한다. PR 파일 하나라도 에픽의 dev 대비 변경 파일과 내용(blob)이 같으면 contains 로 본다.
// 삭제된 파일과 빈 파일은 근거로 쓰지 않는다. 경로가 다르면 에픽이 실제로 바꾼 파일이고 흔한 짧은 새 파일이 아닐 때만 본다.
// 반환 값: { state: "read", contains, complete }. complete 가 false 면 어느 한쪽 파일 목록을 끝까지 확인하지 못한 것이다.
export function applyEpicContent(epicHistory, filesText) {
  if (!epicHistory || typeof epicHistory !== "object") return null;
  const usable = (f) => f.status !== "removed" && f.blob !== EMPTY_BLOB;
  const known = (f) => f?.status === "removed" || (SHA_RE.test(f?.blob ?? "") && Boolean(f.status));
  const prFiles = String(filesText ?? "").split("\n").filter(Boolean).map((line) => {
    const [name, , blob, status] = line.split("\t");
    return { path: name, blob, status };
  });
  return Object.fromEntries(Object.entries(epicHistory).map(([epic, h]) => {
    if (h?.state !== "read") return [epic, h];
    const list = Array.isArray(h.files) ? h.files : [];
    const complete = Array.isArray(h.files) && list.length < COMPARE_FILES_LIMIT && list.every(known) && prFiles.length > 0 && prFiles.every(known);
    const mine = list.filter(known).filter(usable);
    const same = new Set(mine.map((f) => `${f.path}\t${f.blob}`));
    const moved = new Set(mine.filter((f) => (f.status === "added" ? f.additions >= MOVED_FILE_MIN_LINES : f.changes > 0)).map((f) => f.blob));
    const content = prFiles.filter(known).filter(usable).some((f) => same.has(`${f.path}\t${f.blob}`) || moved.has(f.blob));
    return [epic, { state: "read", contains: h.contains === true || content, complete }];
  }));
}

// 에픽이 base 일 때만 읽는다. 실패하면 null 이고, 에픽 대상 병합은 다시 실행하도록 거부된다.
export async function readEpicSync(gh, repo, detail) {
  if (!EPIC_NAME_RE.test(detail?.base?.ref ?? "")) return null;
  try {
    const head = detail.head.sha;
    const status = async (from, to) => (from === to ? "identical" : (await gh([`repos/${repo}/compare/${from}...${to}?per_page=1`, "--jq", ".status"])).trim());
    const [headInSource, parents] = await Promise.all([
      status(SOURCE_REF, head),
      Promise.resolve(gh([`repos/${repo}/git/commits/${head}`, "--jq", "[.parents[].sha]"])).then((t) => JSON.parse(t)),
    ]);
    if (!Array.isArray(parents)) return null;
    if (parents.length !== 2) return { headInSource, parentCount: parents.length };
    const [firstInEpic, secondInSource] = await Promise.all([status(detail.base.sha, parents[0]), status(SOURCE_REF, parents[1])]);
    return { headInSource, parentCount: 2, firstInEpic, secondInSource };
  } catch {
    return null;
  }
}

// 남은 예산으로 시간을 자르는 비동기 gh api 읽기.
function ghReader(budgetMs) {
  const deadline = Date.now() + budgetMs;
  const left = () => {
    const l = deadline - Date.now();
    if (l < 150) throw new Error("시간 예산 부족");
    return l;
  };
  const gh = (args, capMs = Infinity) => new Promise((resolve, reject) => {
    execFile("gh", ["api", ...args], {
      encoding: "utf8", timeout: Math.min(left(), capMs), killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024,
    }, (err, out) => (err ? reject(err) : resolve(out)));
  });
  gh.remainingMs = () => deadline - Date.now();
  return gh;
}

// RPL-401: 확인 창의 선택 검사 예외에 필요한 두 읽기(서버 필수 체크 목록, 이전 시도까지의 체크 런).
// 등록된 검사가 실제로 cancelled 일 때만 읽는다. 실패·시간 초과는 null 이고, 다시 읽지 않는다(호출자는 엄격한 판정을 쓴다).
const OPTIONAL_READ_CAP_MS = 1200;
const RECHECK_RESERVE_MS = 700; // 뒤에 남은 PR 상세 재확인 몫. 추가 읽기가 이 시간을 쓰지 못하게 한다.
async function readOptionalFacts(gh, repo, sha, baseRef, checks, names) {
  const runs = Array.isArray(checks?.check_runs) ? checks.check_runs : [];
  if (names.length === 0 || !runs.some((c) => c?.conclusion === "cancelled" && names.includes(c?.name))) return null;
  const cap = Math.min(OPTIONAL_READ_CAP_MS, gh.remainingMs() - RECHECK_RESERVE_MS);
  if (typeof baseRef !== "string" || cap < 100) return null;
  const read = (endpoint) => gh([endpoint], cap).then((t) => JSON.parse(t)).catch(() => null);
  const [rules, attempts] = await Promise.all([
    read(`repos/${repo}/rules/branches/${encodeURIComponent(baseRef)}?per_page=100`),
    read(`repos/${repo}/commits/${sha}/check-runs?filter=all&per_page=100`),
  ]);
  return { baseRef, rules, attempts };
}

// pr-finish 의 순차 읽기가 쓰는 에픽 사실 묶음. 훅의 readAll 과 같은 함수로 읽는다.
export async function readEpicFacts(repo, detail, epics, budgetMs) {
  const gh = ghReader(budgetMs);
  const [epicSync, epicHistory] = await Promise.all([readEpicSync(gh, repo, detail), readEpicHistory(gh, repo, detail.head.sha, epics)]);
  return { epicSync, epicHistory };
}

export async function readAll(repo, pr, sha, budgetMs, epics = [], optionalNames = []) {
  const gh = ghReader(budgetMs);
  const listPaged = async (endpoint) => {
    const rows = [];
    for (let page = 1; page <= PAGE_LIMIT; page++) {
      const sep = endpoint.includes("?") ? "&" : "?";
      const batch = JSON.parse(await gh([`${endpoint}${sep}per_page=100&page=${page}`]));
      if (!Array.isArray(batch)) throw new Error("응답 형식 오류");
      rows.push(...batch);
      if (batch.length < 100) return rows;
    }
    throw new Error("페이지 상한 초과");
  };
  const base = `repos/${repo}`;
  const detailUrl = `${base}/pulls/${pr}`;
  // 1차(동시): PR 상세, main 끝, 코멘트, 체크 런. 파일 목록은 아직 읽지 않는다(R3-2: 첫 PR 상세가 확정된 뒤에 읽는다).
  // 에픽 이력은 저장소와 HEAD 만 알면 되므로 여기서 함께 읽는다. 읽기 실패는 값(null)으로 돌아온다.
  const [before, mainTip, comments, checks, epicHistory] = await Promise.allSettled([
    gh([detailUrl]).then((t) => JSON.parse(t)),
    gh([mainRefEndpoint(repo)]).then(parseMainTip),
    listPaged(`${base}/issues/${pr}/comments`),
    gh([`${base}/commits/${sha}/check-runs?per_page=100`]).then((t) => JSON.parse(t)),
    readEpicHistory(gh, repo, sha, epics),
  ]);
  if (before.status !== "fulfilled" || mainTip.status !== "fulfilled") {
    const failed = [before, mainTip].filter((r) => r.status !== "fulfilled").map((r) => String(r.reason?.message ?? r.reason));
    return { ok: false, error: `필수 읽기 실패: ${failed.join("; ")}` };
  }
  // 2차(동시): 첫 PR 상세의 base·head SHA 로 비교를 읽고, 같은 PR 의 파일 목록을 읽는다. base 가 에픽이면 동기화 사실도 읽는다(RPL-629).
  // 등록된 선택 검사가 취소됐으면 그 판정에 필요한 사실도 함께 읽는다(RPL-401).
  const [compare, files, epicSync, optional] = await Promise.allSettled([
    gh([`${base}/compare/${before.value.base.sha}...${before.value.head.sha}`, "--jq", ".status"]).then((t) => t.trim()),
    gh([`${base}/pulls/${pr}/files`, "--paginate", "--jq", PR_FILES_JQ]),
    readEpicSync(gh, repo, before.value),
    readOptionalFacts(gh, repo, sha, before.value?.base?.ref, checks.status === "fulfilled" ? checks.value : null, optionalNames),
  ]);
  if (compare.status !== "fulfilled" || files.status !== "fulfilled") {
    const failed = [compare, files].filter((r) => r.status !== "fulfilled").map((r) => String(r.reason?.message ?? r.reason));
    return { ok: false, error: `필수 읽기 실패: ${failed.join("; ")}` };
  }
  // 3차: 파일 목록과 비교가 끝난 뒤 PR 상세를 다시 읽어 경쟁(병합 직전 HEAD·base 변경)을 확인한다.
  const after = await gh([detailUrl]).then((t) => ({ status: "fulfilled", value: JSON.parse(t) })).catch((e) => ({ status: "rejected", reason: e }));
  if (after.status !== "fulfilled") {
    return { ok: false, error: `필수 읽기 실패: ${String(after.reason?.message ?? after.reason)}` };
  }
  return {
    ok: true,
    before: before.value,
    after: after.value,
    mainTipSha: mainTip.value,
    compareStatus: compare.value,
    filesText: files.value,
    epicSync: epicSync.status === "fulfilled" ? epicSync.value : null,
    epicHistory: epicHistory.status === "fulfilled" ? epicHistory.value : null,
    comments: comments.status === "fulfilled" && Array.isArray(comments.value) ? comments.value : null,
    checks: checks.status === "fulfilled" && checks.value && typeof checks.value === "object" ? checks.value : null,
    optional: optional.status === "fulfilled" ? optional.value : null,
  };
}

// 직접 실행된 경우에만 동작한다(부모가 execFileSync 로 부른다).
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  // --epic-facts <repo> <HEAD> <base 이름> <base SHA> <예산 ms> <에픽 목록>, 그 밖은 위 인자 + 선택 인자 <에픽 목록(쉼표)> <선택 검사 이름 JSON 배열>.
  const epicMode = process.argv[2] === "--epic-facts";
  const args = process.argv.slice(epicMode ? 3 : 2);
  const [repo, pr, sha, budget] = epicMode ? [args[0], "0", args[1], args[4]] : args;
  const epics = (args[epicMode ? 5 : 4] ?? "").split(",").filter(Boolean);
  let optionalNames = null;
  try {
    optionalNames = JSON.parse((epicMode ? "" : args[5]) || "[]");
  } catch {
    optionalNames = null;
  }
  if (!Array.isArray(optionalNames) || !optionalNames.every((n) => typeof n === "string") || !epics.every((e) => EPIC_NAME_RE.test(e)) || (epicMode && !SHA_RE.test(args[3] ?? "")) || !REPO_RE.test(repo ?? "") || !/^\d+$/.test(pr ?? "") || !SHA_RE.test(sha ?? "") || !/^\d+$/.test(budget ?? "")) {
    process.stdout.write(JSON.stringify({ ok: false, error: "인자 형식 오류" }));
    process.exit(0);
  }
  const read = epicMode
    ? readEpicFacts(repo, { head: { sha }, base: { ref: args[2], sha: args[3] } }, epics, Number(budget))
    : readAll(repo, pr, sha, Number(budget), epics, optionalNames);
  read
    .then((r) => process.stdout.write(JSON.stringify(r)))
    .catch((e) => process.stdout.write(JSON.stringify({ ok: false, error: String(e?.message ?? e) })));
}
