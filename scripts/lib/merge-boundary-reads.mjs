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
// 에픽 동기화 판정에 필요한 GitHub 읽기 경로. 훅(동시 읽기)과 pr-finish(순차 읽기)가 같은 경로를 쓴다.
export const commitParentsArgs = (repo, sha) => [`repos/${repo}/git/commits/${sha}`, "--jq", "[.parents[].sha]"];
export const compareStatusArgs = (repo, from, to) => [`repos/${repo}/compare/${from}...${to}?per_page=1`, "--jq", ".status"];

// 에픽이 base 일 때만 읽는다. 실패하면 null 이고, 그러면 merge commit 만 거부된다(rebase 판정에는 쓰지 않는다).
export async function readEpicSync(gh, repo, detail) {
  if (!EPIC_NAME_RE.test(detail?.base?.ref ?? "")) return null;
  try {
    const head = detail.head.sha;
    const status = async (from, to) => (from === to ? "identical" : (await gh(compareStatusArgs(repo, from, to))).trim());
    const [headInSource, parents] = await Promise.all([
      status(EPIC_SYNC_SOURCE, head),
      Promise.resolve(gh(commitParentsArgs(repo, head))).then((t) => JSON.parse(t)),
    ]);
    if (!Array.isArray(parents) || parents.length !== 2) return { headInSource, parentCount: Array.isArray(parents) ? parents.length : null };
    const [firstInEpic, secondInSource] = await Promise.all([status(detail.base.sha, parents[0]), status(EPIC_SYNC_SOURCE, parents[1])]);
    return { headInSource, parentCount: 2, firstInEpic, secondInSource };
  } catch {
    return null;
  }
}

export async function readAll(repo, pr, sha, budgetMs) {
  const deadline = Date.now() + budgetMs;
  const left = () => {
    const l = deadline - Date.now();
    if (l < 150) throw new Error("시간 예산 부족");
    return l;
  };
  const gh = (args) => new Promise((resolve, reject) => {
    execFile("gh", ["api", ...args], {
      encoding: "utf8", timeout: left(), killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024,
    }, (err, out) => (err ? reject(err) : resolve(out)));
  });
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
  const [before, mainTip, comments, checks] = await Promise.allSettled([
    gh([detailUrl]).then((t) => JSON.parse(t)),
    gh([mainRefEndpoint(repo)]).then(parseMainTip),
    listPaged(`${base}/issues/${pr}/comments`),
    gh([`${base}/commits/${sha}/check-runs?per_page=100`]).then((t) => JSON.parse(t)),
  ]);
  if (before.status !== "fulfilled" || mainTip.status !== "fulfilled") {
    const failed = [before, mainTip].filter((r) => r.status !== "fulfilled").map((r) => String(r.reason?.message ?? r.reason));
    return { ok: false, error: `필수 읽기 실패: ${failed.join("; ")}` };
  }
  // 2차(동시): 첫 PR 상세의 base·head SHA 로 비교를 읽고, 같은 PR 의 파일 목록을 읽는다. base 가 에픽이면 동기화 사실도 읽는다(RPL-629).
  const [compare, files, epicSync] = await Promise.allSettled([
    gh([`${base}/compare/${before.value.base.sha}...${before.value.head.sha}`, "--jq", ".status"]).then((t) => t.trim()),
    gh([`${base}/pulls/${pr}/files`, "--paginate", "--jq", '.[] | [.filename, (.previous_filename // "")] | @tsv']),
    readEpicSync(gh, repo, before.value),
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
    comments: comments.status === "fulfilled" && Array.isArray(comments.value) ? comments.value : null,
    checks: checks.status === "fulfilled" && checks.value && typeof checks.value === "object" ? checks.value : null,
  };
}

// 직접 실행된 경우에만 동작한다(부모가 execFileSync 로 부른다).
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [repo, pr, sha, budget] = process.argv.slice(2);
  if (!REPO_RE.test(repo ?? "") || !/^\d+$/.test(pr ?? "") || !SHA_RE.test(sha ?? "") || !/^\d+$/.test(budget ?? "")) {
    process.stdout.write(JSON.stringify({ ok: false, error: "인자 형식 오류" }));
    process.exit(0);
  }
  readAll(repo, pr, sha, Number(budget))
    .then((r) => process.stdout.write(JSON.stringify(r)))
    .catch((e) => process.stdout.write(JSON.stringify({ ok: false, error: String(e?.message ?? e) })));
}
