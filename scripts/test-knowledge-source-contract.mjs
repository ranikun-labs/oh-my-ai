#!/usr/bin/env node
// RPL-575: 원천 공통 계약 테스트 (Knowledge source contract). 테스트만 추가한다. 제품 코드는 바꾸지 않는다.
//
// 대상 원천: 파일 원천 4-메서드 인터페이스(listMarkdown·readFile·exists·isIgnored)를 구현하는 두 가지.
//   - 로컬 Git 원천: scripts/lib/knowledge-local.mjs (임시 git 디렉터리 픽스처, 실제 git check-ignore 사용)
//   - GitHub 원천: scripts/lib/knowledge-github.mjs (가짜 fetch, 네트워크 호출 없음, 토큰은 더미 값)
// 공통 스위트(sourceContract)는 원천 팩토리 하나를 받아 같은 불변식을 두 원천에 적용한다.
// 이미 고정된 계약만 검사한다. 불변식이 현재 코드와 어긋나면 코드를 고치지 않고 KNOWN_GAP(사유와 함께 건너뜀)으로 보고한다.
//
// 적용한 불변식 (INV 번호는 RPL-573 기준, 계약 근거는 각 테스트 주석의 file:line):
//   INV-01 접근 실패는 '결과 없음'이 아니다: 목록·읽기·무시 판정 실패는 예외로 전파되고, GitHub 실패는 unreachable 상태다.
//   INV-05 잘린 원천 응답은 부분 결과를 내지 않는다: GitHub truncated 트리 → structure_error.
//   INV-06 허용 목록·공개 여부 확인 전에는 원천을 읽지 않는다: GitHub requirePublic 거부 시 ref·트리·blob 호출 0건.
//   INV-09 토큰 값은 오류·사유·URL·스택에 나오지 않는다: GitHub 고정 문구만 낸다.
//   INV-10 knowledge-core는 fs·프로세스·네트워크를 import 하지 않는다: 기존 scripts/test-knowledge-core.mjs 검사를 더 넓은 목록으로 재확인.
//   INV-11 CLI 출력·manifest 바이트: serializeManifest 골든 바이트 픽스처.
//   INV-12 무시 판정 실패: 서버(GitHub)는 fail-closed(structure_error), CLI(로컬)는 경고 후 계속(fail-open).
//   INV-13 계약에 맞지 않는 출력은 돌려주지 않는다: knowledge_resolve 출력 검사(app.mjs 차단 분기는 아래 NOT_RUN 참고).
//
// NOT_RUN (이 테스트에서 검사하지 않음, 사유 포함):
//   - INV-02, INV-03, INV-04, INV-07, INV-08, INV-14: 새 Owner 결정이 필요하다(RPL-573 대기). 구현하지 않았다.
//   - INV-05 로컬 원천: 로컬 디렉터리 순회는 '잘림' 개념이 없다(해당 없음).
//   - INV-06 로컬 원천: 허용 목록은 GitHub 원천 전용이다(해당 없음).
//   - INV-09 로컬 원천: 로컬 원천은 토큰을 받지 않는다(해당 없음).
//   - INV-13 app.mjs 차단 분기 실행: createMcpServer를 띄우려면 MCP SDK 설치(server/node_modules)가 필요해 이 작업 트리에서 실행하지 않았다.
//     여기서는 app.mjs가 같이 쓰는 검사 함수(outputErrors)가 위반 출력을 거르는지만 본다.
//   - 외부 문서·내장 Knowledge 원천: 어댑터가 없어 픽스처를 만들지 않았다(NOT_RUN, PASS로 치지 않는다).
//
// 실행: node scripts/test-knowledge-source-contract.mjs (scripts/test-*.mjs 패턴이라 run-all-tests가 자동으로 고른다)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifestFromSource, serializeManifest } from "./lib/knowledge-core.mjs";
import { createLocalSource } from "./lib/knowledge-local.mjs";
import { GithubReadError, clearGithubSnapshotCache, readGithubSnapshot } from "./lib/knowledge-github.mjs";
import crypto from "node:crypto";

// 가짜 GitHub API (이 파일 전용). server/test 픽스처에 의존하지 않는다(server/ 경계 검사 RPL-575).
// 응답 형태는 knowledge-github.mjs 가 읽는 엔드포인트만 흉내 낸다: 레포 메타, ref, 커밋, 트리, blob.
const sha1 = text => crypto.createHash("sha1").update(text).digest("hex");

function buildRepoFixture({ files, branch = "main", truncated = false, visibility = "public" }) {
  const blobs = new Map();
  const tree = [];
  for (const [p, content] of Object.entries(files)) {
    const sha = sha1("blob:" + p + ":" + content);
    blobs.set(sha, content);
    tree.push({ path: p, mode: "100644", type: "blob", sha, size: Buffer.byteLength(content) });
  }
  const commitSha = sha1("commit:" + branch + ":" + JSON.stringify(files));
  return { branch, commitSha, treeSha: sha1("tree:" + commitSha), truncated, visibility, tree, blobs };
}

// repos: { "owner/repo": buildRepoFixture(...) }. faults: { 경로 접두사: { status | networkError | hang, body, headers } }.
// record: 모든 호출의 method·URL을 쌓는다(호출 0건 검사용).
function fakeGithub(repos, { faults = {}, record = [] } = {}) {
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init = {}) => {
    record.push({ method: init.method, url: String(url) });
    const u = new URL(url);
    const p = u.pathname;
    for (const [prefix, fault] of Object.entries(faults)) {
      if (!(p + u.search).startsWith(prefix)) continue;
      if (fault.hang) {
        return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
      }
      if (fault.networkError) throw new TypeError("fetch failed");
      return new Response(fault.body ?? "", { status: fault.status, headers: fault.headers ?? {} });
    }
    const meta = /^\/repos\/([^/]+)\/([^/]+)$/.exec(p);
    if (meta) {
      const info = repos[meta[1] + "/" + meta[2]];
      if (!info) return json(404, { message: "Not Found" });
      return json(200, { private: info.visibility !== "public", visibility: info.visibility });
    }
    const m = /^\/repos\/([^/]+)\/([^/]+)\/git\/(.+)$/.exec(p);
    const fx = m ? repos[m[1] + "/" + m[2]] : undefined;
    if (!fx) return json(404, { message: "Not Found" });
    const rest = m[3];
    if (rest.startsWith("ref/heads/")) return json(200, { ref: "refs/heads/" + fx.branch, object: { type: "commit", sha: fx.commitSha } });
    if (rest === "commits/" + fx.commitSha) return json(200, { sha: fx.commitSha, tree: { sha: fx.treeSha } });
    if (rest === "trees/" + fx.treeSha) return json(200, { sha: fx.treeSha, truncated: fx.truncated, tree: fx.tree });
    if (rest.startsWith("blobs/")) {
      const sha = rest.slice("blobs/".length);
      if (!fx.blobs.has(sha)) return json(404, { message: "Not Found" });
      return json(200, { encoding: "base64", content: Buffer.from(fx.blobs.get(sha)).toString("base64") });
    }
    return json(404, { message: "Not Found" });
  };
  return { fetchImpl, record };
}

const here = path.dirname(fileURLToPath(import.meta.url));
const DUMMY_TOKEN = "dummy-token-value";
const SPEC = { id: "docs-a", remote: "https://github.com/acme/docs-a", branch: "main" };
const BASE_FILES = {
  "README.md": "# docs\n",
  "adr/ADR-0001-x.md": "---\nid: ADR-0001\nstatus: accepted\n---\n# ADR-0001 x\n",
};
const knownGaps = [];

// 집계 상자. PASS·FAIL·SKIP·NOT_RUN 을 각각 따로 센다. SKIP·NOT_RUN 은 PASS 로 세지 않는다.
function makeTally() {
  return { passed: 0, failed: 0, skipped: 0, notRun: 0 };
}
const tally = makeTally();

// 전제를 만들 수 없어 검사를 돌리지 못한 케이스가 던지는 신호. runCase 가 잡아 skipped 로만 센다(PASS 아님).
class SkipSignal extends Error {
  constructor(caseName, reason) {
    super(`${caseName} — ${reason}`);
    this.name = "SkipSignal";
    this.caseName = caseName;
    this.reason = reason;
  }
}
function skip(name, reason) {
  throw new SkipSignal(name, reason);
}

// 실행하지 않은 항목(NOT_RUN)을 따로 세고 한 줄로 남긴다. PASS·SKIP 어디에도 넣지 않는다.
function notRunLine(t, message, log = console.log) {
  t.notRun += 1;
  log(`NOT_RUN ${message}`);
}

// 케이스 하나를 돌려 상자에 집계한다. SkipSignal 은 skipped, 그 밖의 예외는 failed, 정상 종료만 passed.
async function runCase(t, name, fn, log = console.log) {
  try {
    await fn();
    t.passed += 1;
    log(`PASS ${name}`);
  } catch (e) {
    if (e instanceof SkipSignal) {
      t.skipped += 1;
      log(`SKIP ${e.caseName} — ${e.reason}`);
      return;
    }
    t.failed += 1;
    log(`FAIL ${name}\n${e.stack}`);
  }
}

// 실패가 확인된 불변식을 건너뛰면서 사유를 남긴다. 현재 코드와 어긋나는 항목은 여기에 적는다.
function knownGap(name, reason) {
  knownGaps.push({ name, reason });
  console.log(`KNOWN_GAP ${name} — ${reason}`);
}

async function test(name, fn) {
  return runCase(tally, name, fn);
}

// ---------- 원천 팩토리 ----------

// 로컬 원천: 임시 디렉터리에 파일을 쓰고 git 저장소로 만든다. 무시 판정은 실제 git check-ignore 가 한다.
function localFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpl575-local-"));
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  const init = spawnSync("git", ["-C", dir, "init", "-q"], { encoding: "utf8" });
  assert.equal(init.status, 0, `git init 실패: ${init.stderr}`);
  return { source: createLocalSource(dir), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// GitHub 원천: 가짜 fetch로 고정 SHA를 읽는다. 호출 기록(record)과 장애 주입(faults)을 받는다.
async function githubFixture(files, { overrides = {}, faults = {}, record = [], token, timeoutMs } = {}) {
  clearGithubSnapshotCache();
  const repo = buildRepoFixture({ files, ...overrides });
  const gh = fakeGithub({ "acme/docs-a": repo }, { faults, record });
  const opened = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl, token, timeoutMs });
  return { source: opened.source, cleanup: () => {} };
}

const SOURCES = [
  { name: "local-git", open: files => localFixture(files) },
  { name: "github-fake", open: files => githubFixture(files) },
];

// 원천을 감싸 특정 메서드만 바꾼다. 나머지는 원래 원천 그대로 둔다.
const wrap = (source, over) => ({ ...source, ...over });

// ---------- 공통 스위트: 두 원천에 같은 불변식을 적용한다 ----------

for (const { name, open } of SOURCES) {
  await test(`[${name}] INV-01 목록 실패는 빈 결과로 바뀌지 않고 전파된다 (core buildManifestFromSource)`, async () => {
    // 근거: scripts/lib/knowledge-core.mjs:399 source.listMarkdown() 호출에 try 가 없다.
    const { source, cleanup } = await open(BASE_FILES);
    try {
      const broken = wrap(source, { listMarkdown: () => { throw new Error("list-fail"); } });
      assert.throws(() => buildManifestFromSource(broken), /list-fail/);
    } finally {
      cleanup();
    }
  });

  await test(`[${name}] INV-01 읽기 실패는 빈 manifest가 아니라 예외로 전파된다`, async () => {
    // 근거: scripts/lib/knowledge-core.mjs:412 source.readFile(rel) 예외를 가리지 않는다.
    const { source, cleanup } = await open(BASE_FILES);
    try {
      const broken = wrap(source, {
        readFile(rel) {
          if (rel === "adr/ADR-0001-x.md") throw new Error("read-fail");
          return source.readFile(rel);
        },
      });
      assert.throws(() => buildManifestFromSource(broken), /read-fail/);
    } finally {
      cleanup();
    }
  });

  await test(`[${name}] INV-12 무시 판정 예외는 가리지 않고 전파된다 (서버 fail-closed 경로)`, async () => {
    // 근거: scripts/lib/knowledge-core.mjs:402 무시 판정 예외는 그대로 전파한다(주석 "원천의 예외는 가리지 않고 그대로 전파한다").
    const { source, cleanup } = await open(BASE_FILES);
    try {
      const broken = wrap(source, { isIgnored() { throw new Error("ignore-fail"); } });
      assert.throws(() => buildManifestFromSource(broken), /ignore-fail/);
    } finally {
      cleanup();
    }
  });

  await test(`[${name}] 호출 순서: 무시된 파일은 readFile을 받지 않고 unlisted(ignored)로만 남는다`, async () => {
    // 근거: scripts/lib/knowledge-core.mjs:6-7 헤더 계약("무시된 파일은 readFile 을 받지 않는다"), :403 unlisted ignored.
    const files = { ...BASE_FILES, ".gitignore": "secret-draft.md\n", "secret-draft.md": "---\nid: ADR-0099\nstatus: accepted\n---\n# secret\n" };
    const { source, cleanup } = await open(files);
    try {
      const reads = [];
      const counting = wrap(source, {
        readFile(rel) {
          reads.push(rel);
          return source.readFile(rel);
        },
      });
      const built = buildManifestFromSource(counting);
      assert.ok(!reads.includes("secret-draft.md"), `무시된 파일을 읽었다: ${reads.join(", ")}`);
      assert.deepEqual(built.unlisted.filter(u => u.reason === "ignored").map(u => u.path), ["secret-draft.md"]);
      assert.ok(!built.manifest.documents.some(d => d.path === "secret-draft.md"), "무시된 파일이 목록에 들어갔다");
    } finally {
      cleanup();
    }
  });
}

// ---------- 로컬 Git 원천 전용 ----------

await test("[local-git] INV-12 CLI fail-open: git 작업 트리가 아니면 경고만 남기고 거르지 않는다", async () => {
  // 근거: scripts/lib/knowledge-local.mjs:41-44 (rev-parse 실패 → warn 후 빈 무시 목록), :2 헤더(fail-open).
  // 전제: 임시 디렉터리가 git 작업 트리 밖이어야 한다. 상위 디렉터리에 저장소가 있으면 전제가 깨진다.
  // GIT_CEILING_DIRECTORIES 로 git 이 임시 디렉터리의 부모(상위)를 넘어 올라가지 못하게 하고,
  // 같은 환경에서 실제로 작업 트리가 아닌지 먼저 확인한다. 확인이 안 되면 PASS 하지 않고 SKIP 사유를 남긴다.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpl575-nogit-"));
  const savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
  try {
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
    const probe = spawnSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
    if (probe.status === 0) {
      skip("[local-git] INV-12 CLI fail-open", "임시 디렉터리가 git 작업 트리 안이라 전제를 만들 수 없다(환경 의존, 검사 미실행)");
    }
    fs.writeFileSync(path.join(dir, "a.md"), "# a\n");
    const built = buildManifestFromSource(createLocalSource(dir));
    assert.ok(built.warnings.some(w => /not a git work tree: \.gitignore filtering skipped/.test(w)), `경고 없음: ${built.warnings}`);
    assert.deepEqual(built.unlisted.filter(u => u.reason === "ignored"), []);
    assert.ok(built.warnItems.some(w => w.path === null), "경고 항목에 path null 이 없다");
  } finally {
    if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- GitHub 원천 전용 ----------

await test("[github-fake] INV-05 truncated 트리는 부분 결과 없이 structure_error로 실패한다", async () => {
  // 근거: scripts/lib/knowledge-github.mjs:288 tree?.truncated === true → tree_truncated, :50 GITHUB_REASONS.tree_truncated structure_error.
  const repo = buildRepoFixture({ files: BASE_FILES, truncated: true });
  const gh = fakeGithub({ "acme/docs-a": repo });
  const err = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl }).then(() => null, e => e);
  assert.ok(err instanceof GithubReadError, "GithubReadError 가 아니다");
  assert.equal(err.reason, "tree_truncated");
  assert.equal(err.state, "structure_error");
});

await test("[github-fake] INV-06 비공개 레포는 ref·트리·blob을 읽기 전에 거부한다 (호출 0건 검사)", async () => {
  // 근거: scripts/lib/knowledge-github.mjs:266-270 requirePublic 확인이 ref(:275 부근)보다 먼저 온다. 거부 사유 repo_not_public.
  const repo = buildRepoFixture({ files: BASE_FILES, visibility: "private" });
  const record = [];
  const gh = fakeGithub({ "acme/docs-a": repo }, { record });
  const err = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl, requirePublic: true }).then(() => null, e => e);
  assert.equal(err?.reason, "repo_not_public");
  assert.equal(err?.state, "unreachable");
  const paths = record.map(r => new URL(r.url).pathname);
  assert.deepEqual(paths, ["/repos/acme/docs-a"], `레포 메타 확인 외 호출이 있다: ${paths.join(", ")}`);
});

await test("[github-fake] INV-01 접근 실패 상태는 모두 unreachable 이고 '문서 없음'이라고 말하지 않는다", async () => {
  // 근거: scripts/lib/knowledge-github.mjs:40-56 GITHUB_REASONS 는 모두 state unreachable 또는 structure_error, 고정 문구에 '문서 없음…아니다'.
  const cases = [
    { status: 401, reason: "github_unauthorized" },
    { status: 403, reason: "github_forbidden" },
    { status: 404, reason: "github_not_found" },
    { status: 429, reason: "github_rate_limited" },
    { status: 500, reason: "github_unavailable" },
  ];
  for (const { status, reason } of cases) {
    const faults = { "/repos/acme/docs-a/git/ref/": { status, body: "{}" } };
    const err = await githubFixture(BASE_FILES, { faults }).then(() => null, e => e);
    assert.equal(err?.reason, reason, `status ${status}`);
    assert.equal(err?.state, "unreachable", `status ${status} state`);
    assert.match(err.message, /문서 없음.*아니다/, `status ${status} 문구`);
  }
  const net = await githubFixture(BASE_FILES, { faults: { "/repos/acme/docs-a/git/ref/": { networkError: true } } }).then(() => null, e => e);
  assert.equal(net?.reason, "network_error");
  assert.equal(net?.state, "unreachable");
  const hung = await githubFixture(BASE_FILES, { faults: { "/repos/acme/docs-a/git/ref/": { hang: true } }, timeoutMs: 50 }).then(() => null, e => e);
  assert.equal(hung?.reason, "timeout");
  assert.equal(hung?.state, "unreachable");
});

await test("[github-fake] INV-09 토큰 값은 오류 메시지·사유·URL·스택 어디에도 나오지 않는다", async () => {
  // 근거: scripts/lib/knowledge-github.mjs:39 GITHUB_REASONS 고정 문구만 쓴다(응답 본문·헤더·토큰·URL 미포함, 헤더 주석).
  const record = [];
  const faultsList = [
    { "/repos/acme/docs-a/git/ref/": { status: 401, body: `{"message":"Bad credentials ${DUMMY_TOKEN}"}` } },
    { "/repos/acme/docs-a/git/ref/": { status: 403, body: DUMMY_TOKEN } },
    { "/repos/acme/docs-a/git/ref/": { status: 429, body: "{}", headers: { "retry-after": "60", "x-ratelimit-reset": "1800000000" } } },
    { "/repos/acme/docs-a/git/ref/": { status: 500, body: DUMMY_TOKEN } },
    { "/repos/acme/docs-a/git/ref/": { networkError: true } },
  ];
  for (const faults of faultsList) {
    const err = await githubFixture(BASE_FILES, { faults, record, token: DUMMY_TOKEN }).then(() => null, e => e);
    assert.ok(err instanceof GithubReadError, "GithubReadError 가 아니다");
    const surface = [err.message, err.reason, err.state, String(err.retryAt), String(err.stack), String(err)].join("\n");
    assert.ok(!surface.includes(DUMMY_TOKEN), `오류 표면에 토큰이 있다: ${err.reason}`);
  }
  assert.ok(record.length > 0, "호출 기록이 비었다");
  for (const r of record) assert.ok(!r.url.includes(DUMMY_TOKEN), "요청 URL에 토큰이 있다");
});

await test("[github-fake] INV-12 서버 fail-closed: 해석 못 하는 .gitignore 는 structure_error로 실패한다", async () => {
  // 근거: scripts/lib/knowledge-github.mjs:124 부정(!) 규칙 → gitignore_unsupported, GITHUB_REASONS.gitignore_unsupported structure_error.
  const err = await githubFixture({ ...BASE_FILES, ".gitignore": "!keep.md\n" }).then(() => null, e => e);
  assert.equal(err?.reason, "gitignore_unsupported");
  assert.equal(err?.state, "structure_error");
});

await test("[github-fake] INV-12 하위 .gitignore 가 있으면 fail-closed (nested_gitignore)", async () => {
  // 근거: scripts/lib/knowledge-github.mjs 4) 단계 nested_gitignore 검사.
  const err = await githubFixture({ ...BASE_FILES, "adr/.gitignore": "*.tmp\n" }).then(() => null, e => e);
  assert.equal(err?.reason, "nested_gitignore");
  assert.equal(err?.state, "structure_error");
});

// ---------- 코어 (원천과 무관) ----------

await test("[core] INV-11 manifest 직렬화 바이트 골든: 고정 입력은 고정 바이트를 낸다", () => {
  // 근거: scripts/lib/knowledge-core.mjs:525-527 serializeManifest = JSON.stringify(m, null, 2) + "\n".
  const fixed = { schema: 1, documents: [{ id: "ADR-0001", path: "adr/ADR-0001-x.md", title: "ADR-0001 x" }] };
  const golden = [
    "{",
    '  "schema": 1,',
    '  "documents": [',
    "    {",
    '      "id": "ADR-0001",',
    '      "path": "adr/ADR-0001-x.md",',
    '      "title": "ADR-0001 x"',
    "    }",
    "  ]",
    "}",
    "",
  ].join("\n");
  assert.equal(serializeManifest(fixed), golden);
});

// INV-10 판정기. 주석을 지우고 코드 텍스트에서 금지 패턴을 찾는다(보수적: 오탐은 허용, 누락은 막는다).
// 금지: 정적·동적 import, require, createRequire, eval, new Function, 전역 객체(globalThis·global·process·fetch·Function 생성자),
// 금지 모듈 지정자(fs·child_process·net·http·https·dns·tls·dgram·worker_threads·cluster·vm·module·v8·inspector·process, node: 접두사 포함).
const FORBIDDEN_SPECIFIER = "(?:node:)?(?:fs|fs/promises|child_process|net|http|https|dns|tls|dgram|worker_threads|cluster|vm|module|inspector|v8|process)";
const IMPURE_PATTERNS = [
  [/^\s*import\b/m, "정적 import 문"],
  [/\bimport\s*\(/, "동적 import()"],
  [/\brequire\s*\(/, "require()"],
  [/\bcreateRequire\b/, "createRequire"],
  [/\beval\s*\(/, "eval()"],
  [/\bFunction\b/, "Function 생성자(new Function 포함)"],
  [/\bglobalThis\b|\bglobal\b/, "전역 객체(globalThis·global)"],
  [/\bprocess\b/, "process 참조(getBuiltinModule 포함)"],
  [/\bfetch\b/, "fetch 참조"],
  [new RegExp(`["'\`]${FORBIDDEN_SPECIFIER}["'\`]`), "금지 모듈 지정자 문자열"],
];
export function impureUses(text) {
  const noBlock = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const code = noBlock.split("\n").filter(l => !/^\s*\/\//.test(l)).join("\n");
  const found = [];
  for (const [re, label] of IMPURE_PATTERNS) if (re.test(code)) found.push(label);
  return found;
}

await test("[core] INV-10 knowledge-core 는 fs·프로세스·네트워크를 import 하거나 동적으로 얻지 않는다 (강화 판정기)", () => {
  // 근거: scripts/lib/knowledge-core.mjs 헤더 1행("파일시스템·git·프로세스를 import 하지 않는다"). 기존 검사(test-knowledge-core.mjs:194)보다 넓다.
  const text = fs.readFileSync(path.join(here, "lib", "knowledge-core.mjs"), "utf8");
  assert.deepEqual(impureUses(text), [], "knowledge-core 에 금지 패턴이 있다");
});

// 음성 픽스처: 판정기가 각 패턴을 실제로 잡는지 확인한다. 각 줄은 한 패턴만 가리킨다.
const NEGATIVE_FIXTURES = [
  ['import fs from "node:fs";', "정적 import 문"],
  ['const m = await import("node:fs");', "동적 import()"],
  ['const x = require("fs");', "require()"],
  ['const r = createRequire(import.meta.url);', "createRequire"],
  ['const v = eval("1");', "eval()"],
  ['const g = new Function("return 1");', "Function 생성자(new Function 포함)"],
  ['const p = globalThis.process;', "전역 객체(globalThis·global)"],
  ['const f = process.getBuiltinModule("node:fs");', "process 참조(getBuiltinModule 포함)"],
  ['await fetch("https://example.invalid/");', "fetch 참조"],
  ['const t = globalThis.fetch;', "전역 객체(globalThis·global)"],
  ['export { x } from "node:child_process";', "금지 모듈 지정자 문자열"],
  ['const z = "child_process";', "금지 모듈 지정자 문자열"],
];
await test("[core] INV-10 판정기 음성 픽스처: 금지 패턴 각각을 잡는다", () => {
  for (const [snippet, label] of NEGATIVE_FIXTURES) {
    const found = impureUses(snippet);
    assert.ok(found.includes(label), `패턴을 놓쳤다: "${snippet}" → 판정 ${JSON.stringify(found)}, 기대 ${label}`);
  }
});

// 집계 음성 테스트: SKIP 과 NOT_RUN 이 PASS 로 세어지지 않는지 확인한다. 실제 상자와 분리된 임시 상자를 쓴다.
await test("[harness] 집계: SKIP 은 PASS 로 세지 않고 NOT_RUN 은 따로 센다 (RPL-575 음성 테스트)", async () => {
  const probe = makeTally();
  const quiet = () => {};
  await runCase(probe, "skip 케이스", () => skip("skip 케이스", "전제 없음"), quiet);
  await runCase(probe, "통과 케이스", () => {}, quiet);
  await runCase(probe, "실패 케이스", () => { throw new Error("의도된 실패"); }, quiet);
  notRunLine(probe, "미실행 케이스", quiet);
  assert.deepEqual(probe, { passed: 1, failed: 1, skipped: 1, notRun: 1 });
});

await test("[core] INV-10 판정기 양성 대조: 주석·순수 코드는 위반으로 세지 않는다", () => {
  const clean = '// import fs from "node:fs"; fetch(x)\n/* require("fs") */\nexport const add = (a, b) => a + b;\n';
  assert.deepEqual(impureUses(clean), []);
});


// ---------- 결과 ----------

notRunLine(tally, "INV-02, INV-03, INV-04, INV-07, INV-08, INV-14: 새 Owner 결정 필요(RPL-573 대기), 구현하지 않음");
notRunLine(tally, "INV-05·INV-06·INV-09 로컬 원천: 해당 개념 없음");
notRunLine(tally, "외부 문서·내장 Knowledge 원천: 어댑터 없음, 픽스처 미작성");
console.log("INV-13·INV-01(서버 매핑)·INV-06(서버)·INV-09(서버)는 server/test/beta-knowledge-source-contract.test.mjs 로 옮겼다(server/ 경계).");
console.log(`\nSUMMARY passed=${tally.passed} failed=${tally.failed} skipped=${tally.skipped} not_run=${tally.notRun} known_gap=${knownGaps.length}`);
if (tally.failed > 0) process.exit(1);
