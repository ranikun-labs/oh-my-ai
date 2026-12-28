// RPL-608 DEV 채널 전용: 문서 저장소 dev 에만 있거나 dev 에서 바뀐 문서를 "검토 중"으로 알린다.
// 유효 판정은 main 만 쓴다. 이 모듈은 main 판정이 끝난 뒤에 읽기만 하고, 그 결과·경고·종료 코드를 바꾸지 않는다.
// dev 의 status 는 승인 증거가 아니므로(dev 병합은 Owner 확인 없이 된다) 결과에 싣지 않는다.
// 서버도 읽는 knowledge-resolve.mjs 가 이 파일을 불러오지 않게 한다. CLI 진입점(knowledge.mjs)이 만들어 넘긴다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MANIFEST_FILE, buildManifestFromSource, judgeRepo, readHeadings, readTitle } from "./knowledge-core.mjs";
import { IgnoreCheckError, createSnapshotSource, gitRunFailure } from "./knowledge-local.mjs";
import { extractTree, git, gitError, normalizeRemote } from "./knowledge-resolve.mjs";
import { UPDATE_CHANNEL_BRANCHES, resolveUpdateChannel } from "./update-channel.mjs";

const DEV = UPDATE_CHANNEL_BRANCHES.dev;
const DEV_REF = `refs/remotes/origin/${DEV}`;
const FETCH_TIMEOUT_MS = 30000;
const REASON_TEXT = { dev_only: "dev에만 있음", dev_changed: "dev에서 바뀜" };

class Unknown extends Error {}

/** DEV 채널이고 기준을 확인했을 때만 확인기를 만든다. 그 밖에는 null 이며 출력이 바뀌지 않는다. */
export function createInReview({ repoRoot, env = process.env }) {
  let channel;
  try {
    channel = resolveUpdateChannel({ repoRoot, env });
  } catch {
    return null;
  }
  if (channel.channel !== "dev" || channel.state !== "ready") return null;
  const repos = {};
  const documents = [];
  return {
    // main: processRepo 의 반환값. 저장소마다 한 번만 부른다(추가 fetch 도 저장소별 최대 1회).
    check(repo, root, opts, keys, main) {
      const entry = { state: "unknown", dev_sha: null, fetched: false, count: null };
      repos[repo.id] = entry;
      try {
        const found = compareDev(repo, path.join(root, repo.id), opts, keys, main, entry);
        entry.count = found.length;
        documents.push(...found.map(d => ({ ...d, verified: entry.state === "ok" })));
      } catch (e) {
        entry.state = "unknown";
        entry.reason = e instanceof Unknown || e instanceof IgnoreCheckError ? e.message : `확인 중 오류 (${e.code ?? e.name})`;
      }
    },
    // only: show 처럼 문서 하나만 볼 때의 id. withDocuments 가 false 면 개수만 낸다.
    report({ withDocuments, only = null }) {
      const docs = only === null ? documents : documents.filter(d => d.id === only);
      const perRepo = Object.fromEntries(Object.entries(repos).map(([id, r]) => [id, r.count === null ? r : { ...r, count: docs.filter(d => d.repo === id).length }]));
      // 한 저장소도 확인하지 못했으면 0·빈 목록이 아니라 null 이다(json 을 읽는 쪽이 "없음"으로 보지 않게 한다).
      const states = Object.values(repos);
      const checked = states.filter(r => r.count !== null).length;
      const known = value => (checked ? value : null);
      return { count: known(docs.length), complete: checked > 0 && checked === states.length, repos: perRepo, ...(withDocuments ? { documents: known(docs) } : {}) };
    },
    resolveLines,
    showLines,
  };
}

const uncheckedOf = report => Object.entries(report.repos).filter(([, r]) => r.count === null);
const uncheckedLines = report => uncheckedOf(report).map(([id, r]) => `검토 중 문서 확인 못 함: ${id} — ${r.reason} ('없음'이 아니다)`);

function resolveLines(report) {
  const lines = [];
  const unchecked = uncheckedOf(report).length;
  // 한 저장소도 확인하지 못했으면 0개라고 쓰지 않는다.
  if (unchecked < Object.keys(report.repos).length) {
    const marks = [
      ...(unchecked ? ["확인한 저장소만"] : []),
      ...(Object.values(report.repos).some(r => ["offline", "stale_clone"].includes(r.state)) ? ["미확인: 로컬 기준 포함"] : []),
    ];
    const list = report.count && !report.documents ? " 목록: --include-draft" : "";
    lines.push(`검토 중 ${report.count}개${marks.length ? ` (${marks.join(", ")})` : ""} — 승인 전 ${DEV} 문서이며 유효 근거가 아니다.${list}`);
    for (const d of report.documents ?? []) lines.push(`  ${d.repo} ${d.id}${d.verified ? "" : " (미확인)"} — ${REASON_TEXT[d.reason]}${d.title ? ` / ${d.title}` : ""}`);
  }
  return [...lines, ...uncheckedLines(report)];
}

function showLines(report, hasBody) {
  const body = hasBody ? "아래 본문은 main 기준이다." : `${DEV} 본문은 보여 주지 않는다.`;
  return [
    ...(report.documents ?? []).map(d => `검토 중(승인 전): ${d.repo} ${d.id} — ${REASON_TEXT[d.reason]}${d.verified ? "" : " (미확인)"}. 유효 근거가 아니다. ${body}`),
    ...uncheckedLines(report),
  ];
}

function compareDev(repo, clone, opts, keys, main, entry) {
  // main 을 판정하지 못했으면 비교 기준이 없다. 원격 주소 검사도 main 조회에서 통과한 저장소만 여기까지 온다.
  if (!main.judged) throw new Unknown(`main 문서를 판정하지 못해 비교할 수 없음 (${main.coverage.state})`);
  const mainSha = main.coverage.manifest_sha;
  // --offline 에서는 일부만 받은(partial) 클론이 빠진 객체를 몰래 받지 않게 한다.
  const env = { GIT_TERMINAL_PROMPT: "0", ...(opts.offline ? { GIT_NO_LAZY_FETCH: "1" } : {}) };
  const run = (args, timeout) => git(clone, args, env, timeout);
  // 0 이 아닌 종료 코드에 뜻이 있는 명령용. 실행 자체가 실패한 것은 그 뜻(없음 등)으로 읽지 않는다.
  const ask = (args, what) => {
    const r = run(args);
    if (r.status === null) throw new Unknown(`${what} 읽기 실패: ${gitRunFailure(r)}`);
    return r;
  };
  const must = (args, what) => {
    const r = ask(args, what);
    if (r.status !== 0) throw new Unknown(`${what} 읽기 실패`);
    return r.stdout;
  };
  const remote = must(["remote", "get-url", "origin"], "원격 주소").trim();
  if (normalizeRemote(remote) !== normalizeRemote(repo.remote)) throw new Unknown("원격 주소가 등록된 저장소와 다름");

  if (opts.offline) entry.state = "offline";
  // main fetch 가 실패했으면 같은 원격에 다시 시도하지 않는다.
  else if (main.coverage.state === "stale_clone") entry.state = "stale_clone";
  else {
    // main 과 따로 받는다. 한 번에 받으면 dev 가 없는 저장소에서 main 갱신까지 실패한다.
    const f = run(["fetch", "origin", `+refs/heads/${DEV}:${DEV_REF}`], FETCH_TIMEOUT_MS);
    if (f.status !== 0) throw new Unknown(`origin/${DEV} 를 받지 못함: ${gitError(f, remote) || "시간 초과 또는 중단"}`);
    entry.fetched = true;
    entry.state = "ok";
  }
  const dev = ask(["rev-parse", "--verify", "--quiet", `${DEV_REF}^{commit}`], `origin/${DEV}`);
  if (dev.status !== 0) throw new Unknown(`로컬에 origin/${DEV} 없음`);
  const devSha = dev.stdout.trim();
  entry.dev_sha = devSha;

  // 공통 조상. main 만 앞서 나간 변경을 "dev 에서 바뀜"으로 세지 않기 위해 쓴다. 이력이 잘린 클론에서는 없을 수 있다.
  const mb = ask(["merge-base", mainSha, devSha], "공통 조상");
  const baseSha = mb.status === 0 ? mb.stdout.trim() : null;
  if (devSha === mainSha || devSha === baseSha) return [];

  const blobs = sha => new Map(must(["ls-tree", "-r", "-z", "--full-tree", sha], "문서 목록").split("\0").filter(Boolean).map(line => {
    const tab = line.indexOf("\t");
    return [line.slice(tab + 1), line.slice(0, tab).split(" ")[2]];
  }));
  const mainBlobs = blobs(mainSha);
  const devBlobs = blobs(devSha);
  const baseBlobs = baseSha ? blobs(baseSha) : new Map();
  // main 목록은 판정 과정에서 원문과 같음을 확인한 커밋의 것이다.
  const mainDocs = new Map(JSON.parse(must(["show", `${mainSha}:${MANIFEST_FILE}`], "main 문서 목록")).documents.map(d => [d.id, d]));

  const reasonOf = d => {
    const m = mainDocs.get(d.id);
    const blob = devBlobs.get(d.path);
    const touchedOnDev = blob !== baseBlobs.get(d.path);
    if (!m) return touchedOnDev ? "dev_only" : null;
    if (touchedOnDev && blob !== mainBlobs.get(m.path)) return "dev_changed";
    // 원문은 그대로여도 dev 의 다른 문서가 이 문서를 새로 대체하면 알린다.
    return d.superseded_by.some(id => !m.superseded_by.includes(id)) ? "dev_changed" : null;
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ohmyai-in-review-"));
  try {
    const ex = extractTree(clone, devSha, tmp, remote, env);
    if (!ex.ok) throw new Unknown(ex.error);
    const built = buildManifestFromSource(createSnapshotSource(tmp));
    // 구조 오류(id 중복 등)가 있으면 목록을 믿을 수 없다. dev 의 목록 파일이 낡은 것(drift)은 판정에 쓰지 않으므로 막지 않는다.
    if (built.errors.length) throw new Unknown(`origin/${DEV} 문서 구조 오류 ${built.errors.length}건: ${built.errors[0]}`);
    const docs = built.manifest.documents.map(d => {
      const text = fs.readFileSync(path.join(tmp, d.path), "utf8");
      return { ...d, title: readTitle(text), headings: readHeadings(text) };
    });
    // 주제·유형 일치만 빌려 쓴다. dev 문서의 판정값은 버린다.
    const matched = judgeRepo(repo.id, docs, { types: opts.types, includeDraft: true, noPartial: false }, keys);
    const wanted = new Set([...matched.results, ...matched.excluded, ...main.judged.results, ...main.judged.excluded].map(d => d.id));
    return docs.filter(d => wanted.has(d.id)).flatMap(d => {
      const reason = reasonOf(d);
      return reason ? [{ repo: repo.id, id: d.id, path: d.path, type: d.type, title: d.title, reason }] : [];
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
