// RPL-294: 압축 묶음 읽기 테스트 (node:test). 네트워크 없이 가짜 GitHub·codeload 만 쓴다.
// 핵심 계약: 묶음은 가져오는 방법만 바꾼다. 응답은 파일별 읽기와 바이트까지 같아야 한다.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import zlib from "node:zlib";
import { MAX_TOTAL_BYTES, clearGithubSnapshotCache, githubSnapshotCacheStats } from "../../scripts/lib/knowledge-github.mjs";
import { TARBALL_LIMITS, readTarball } from "../../scripts/lib/knowledge-tarball.mjs";
import { runKnowledgeResolve } from "../src/tools/knowledge-resolve.mjs";
import { buildRepoFixture, fakeGithub, sha1 } from "./fixtures/fake-github.mjs";
import { ROOT, TAR_END, fakeGithubWithTarball, pack, paxRecord, tarEntries, tarEntry } from "./fixtures/fake-tarball.mjs";

const TOKEN = "ghp_FAKE_TARBALL_TEST_TOKEN";
const IDS = ["docs-a", "docs-b", "docs-c", "docs-d"];
const REPOS = IDS.map(id => ({ id, remote: `https://github.com/acme/${id}`, branch: "main" }));
const ONE = [REPOS[0]];
const ENV = { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: IDS.map(id => `acme/${id}`).join(","), OHMYAI_GITHUB_TOKEN: TOKEN };
const ON = { ...ENV, OHMYAI_KNOWLEDGE_TARBALL: "on" };

const adr = (n, title, extra = "") => `---\nid: ADR-${n}\nstatus: accepted\n${extra}---\n# ADR-${n} ${title}\n\n본문 ${title}\n`;
const FILES = {
  "README.md": "# 한글 문서\n",
  ".gitignore": "drafts/\n",
  "drafts/d.md": "# 추적되는 무시 대상\n",
  "src/code.txt": "문서가 아닌 파일\n",
  "adr/ADR-0001-redis.md": adr("0001", "Redis 결정"),
  "adr/ADR-0002-auth.md": adr("0002", "인증 identity", "effective_from: 2026-02-30\n"),
  "adr/ADR-0003-event.md": adr("0003", "outbox event 배포"),
  [`spec/${"long-name-".repeat(12)}.md`]: "---\nid: SPEC-LONG\nstatus: draft\n---\n# PostgreSQL 소유권 고객\n",
};
const fixture = (over = {}) => buildRepoFixture({ files: FILES, symlinks: ["link.md"], ...over });
const single = f => ({ "acme/docs-a": f });

let logs;
beforeEach(() => {
  clearGithubSnapshotCache();
  logs = [];
  mock.method(console, "log", line => logs.push(String(line)));
});
afterEach(() => mock.restoreAll());

const run = (gh, { env = ON, repos = ONE, args = { topic: "Redis" }, readOptions } = {}) => runKnowledgeResolve(args, { repos, env, fetchImpl: gh.fetchImpl, readOptions });
async function runOff(repoMap, opts = {}) {
  clearGithubSnapshotCache();
  const out = await run(fakeGithub(repoMap), { ...opts, env: ENV });
  clearGithubSnapshotCache();
  return out;
}
const same = (a, b) => assert.equal(JSON.stringify(a), JSON.stringify(b));
const count = (gh, part) => gh.record.filter(r => r.url.includes(part)).length;
const fallbackLog = code => [JSON.stringify({ level: "warn", event: "knowledge_tarball_fallback", repo: "docs-a", code })];

// 묶음이 거부되고 파일별 읽기로 같은 응답이 나왔는지 확인한다.
async function expectFallback(options, code, f = fixture()) {
  clearGithubSnapshotCache();
  logs.length = 0;
  const gh = fakeGithubWithTarball(single(f), options);
  const out = await run(gh);
  assert.deepEqual(logs, fallbackLog(code));
  assert.ok(count(gh, "/git/blobs/") > 0, "파일별 읽기가 없다");
  assert.equal(out.coverage["docs-a"].state, "ok");
  same(out, await runOff(single(f)));
  return gh;
}

describe("스위치 (기본 꺼짐)", () => {
  test("정확히 on 이 아니면 요청 순서가 파일별 읽기 그대로이고 묶음을 요청하지 않는다", async () => {
    const f = fixture();
    const blob = p => `git/blobs/${f.tree.find(e => e.path === p).sha}`;
    const docs = f.tree.filter(e => e.mode === "100644" && e.path.endsWith(".md") && !e.path.startsWith("drafts/")).map(e => e.path).sort();
    const manifest = f.tree.find(e => e.path.endsWith(".json")).path;
    const expected = ["", "git/ref/heads/main", `git/commits/${f.commitSha}`, `git/trees/${f.treeSha}?recursive=1`,
      blob(".gitignore"), ...[...docs, manifest].map(blob)].map(p => `https://api.github.com/repos/acme/docs-a${p && "/"}${p}`);
    for (const value of [undefined, "", "ON", "true", "1", " on"]) {
      clearGithubSnapshotCache();
      const gh = fakeGithubWithTarball(single(f));
      await run(gh, { env: { ...ENV, ...(value === undefined ? {} : { OHMYAI_KNOWLEDGE_TARBALL: value }) } });
      assert.deepEqual(gh.record.map(r => r.url), expected, `값: ${value}`);
    }
  });

  test("공개로 확인되지 않은 저장소에는 묶음을 요청하지 않는다", async () => {
    const gh = fakeGithubWithTarball(single(fixture({ visibility: "private" })));
    const out = await run(gh);
    assert.equal(out.coverage["docs-a"].reason, "repo_not_public");
    assert.equal(gh.record.length, 1);
  });
});

describe("두 경로의 응답이 같다", () => {
  test("주제 11개 × 옵션 2개 × 레포 4개(88건)의 전체 응답이 같다", async () => {
    const repoMap = Object.fromEntries(IDS.map((id, i) => [`acme/${id}`, fixture({ files: { ...FILES, "adr/ADR-0009-x.md": adr("0009", `retrieval ${i}`) } })]));
    const topics = ["Redis", "인증", "identity", "outbox", "PostgreSQL 소유권", "배포", "ADR-0003", "retrieval", "event", "고객", undefined];
    let compared = 0;
    for (const topic of topics) {
      for (const extra of [{}, { types: ["spec", "adr", "decision", "history"], include_draft: true }]) {
        const args = { ...(topic ? { topic } : {}), ...extra };
        const off = await runOff(repoMap, { repos: REPOS, args });
        const gh = fakeGithubWithTarball(repoMap);
        same(await run(gh, { repos: REPOS, args }), off);
        assert.equal(count(gh, "/git/blobs/"), 0);
        for (const id of IDS) assert.equal(off.coverage[id].state, "ok");
        compared += IDS.length;
      }
    }
    assert.equal(compared, 88);
    assert.deepEqual(logs, []);
  });

  const many = (dir, n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${dir}/f${i}.md`, `# ${dir} ${i}\n`]));
  const big = "x".repeat(MAX_TOTAL_BYTES);
  for (const [name, over, reason] of [
    [".gitignore 해석 불가", { files: { ...FILES, ".gitignore": "*.md\n!README.md\n" } }, "gitignore_unsupported"],
    ["문서 301개", { files: many("spec", 301), manifest: "missing" }, "too_large"],
    ["문서 합계 5MB 초과", { files: { "a.md": big, "b.md": "b" }, manifest: "missing" }, "too_large"],
    ["트리 잘림", { truncated: true }, "tree_truncated"],
    ["하위 .gitignore", { files: { ...FILES, "adr/.gitignore": "*.tmp\n" } }, "nested_gitignore"],
    ["목록 파일 없음", { manifest: "missing" }, null],
    ["무시 전에는 301개를 넘고 무시 뒤에는 넘지 않음", { files: { ...FILES, ...many("drafts", 300) } }, null],
    ["무시 전에는 5MB를 넘고 무시 뒤에는 넘지 않음", { files: { ...FILES, "drafts/big.md": big } }, null],
  ]) {
    test(`상태와 사유가 같다: ${name}`, async () => {
      const f = fixture(over);
      const off = await runOff(single(f));
      const gh = fakeGithubWithTarball(single(f));
      const out = await run(gh);
      same(out, off);
      assert.equal(out.coverage["docs-a"].reason, reason);
      assert.equal(count(gh, "/git/blobs/"), 0);
      if (reason === null && over.manifest !== "missing") assert.equal(out.coverage["docs-a"].state, "ok");
    });
  }

  test("캐시에 남는 크기는 두 경로가 같다(묶음 원본을 붙들지 않는다)", async () => {
    await run(fakeGithub(single(fixture())), { env: ENV });
    const off = githubSnapshotCacheStats();
    clearGithubSnapshotCache();
    await run(fakeGithubWithTarball(single(fixture())));
    assert.deepEqual(githubSnapshotCacheStats(), off);
  });
});

describe("이동 처리", () => {
  test("이동은 직접 한 번만 따라가고, 이동 요청에 Authorization 이 없다", async () => {
    const gh = fakeGithubWithTarball(single(fixture()));
    await run(gh);
    const [ask, download] = gh.record.slice(-2);
    assert.equal(ask.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(ask.redirect, "manual");
    assert.ok(download.url.startsWith("https://codeload.github.com/"));
    assert.equal(download.redirect, "manual");
    assert.deepEqual(Object.keys(download.headers), ["User-Agent"]);
  });

  for (const [name, redirect] of [
    ["다른 host", () => "https://example.com/x"],
    ["비슷한 host(뒤에 붙임)", () => "https://codeload.github.com.evil.test/x"],
    ["비슷한 host(앞에 붙임)", () => "https://xcodeload.github.com/x"],
    ["점 대신 다른 글자", () => "https://codeloadxgithub.com/x"],
    ["http", () => "http://codeload.github.com/x"],
    ["사용자 정보", () => "https://user:pw@codeload.github.com/x"],
    ["host 모양의 사용자 정보", () => "https://codeload.github.com@evil.test/x"],
    ["포트", () => "https://codeload.github.com:8443/x"],
    ["빈 주소", () => ""],
  ]) {
    test(`허용하지 않은 주소로는 요청하지 않는다: ${name}`, async () => {
      const gh = await expectFallback({ redirect }, "redirect_not_allowed");
      assert.ok(gh.record.every(r => r.url.startsWith("https://api.github.com/")));
    });
  }

  test("두 번째 이동은 따라가지 않는다", async () => {
    const second = () => new Response(null, { status: 302, headers: { location: "https://codeload.github.com/again" } });
    const gh = await expectFallback({ tarball: second }, "download_status");
    assert.equal(count(gh, "codeload.github.com"), 1);
  });
});

describe("파일별 읽기로 넘어가는 경우와 넘어가지 않는 경우", () => {
  const f = fixture();
  const status = (s, headers) => () => new Response("secret-body", { status: s, headers });
  const netFail = () => { throw new TypeError("fetch failed https://secret.example"); };
  const brokenBody = () => new Response(new ReadableStream({ start: c => c.error(new TypeError("terminated")) }));

  for (const [name, options, code] of [
    ["묶음 요청 5xx", { onTarball: status(503) }, "tarball_status"],
    ["묶음 요청 200", { onTarball: status(200) }, "tarball_status"],
    ["묶음 요청 연결 실패", { onTarball: netFail }, "network_error"],
    ["내려받기 연결 실패", { tarball: netFail }, "network_error"],
    ["내려받기 중 끊김", { tarball: brokenBody }, "network_error"],
    ["내려받기 404", { tarball: status(404) }, "download_status"],
    ["내려받기 403", { tarball: status(403) }, "download_status"],
    ["gzip 아님", { tarball: () => Buffer.from("<html>") }, "bad_gzip"],
    ["export-ignore(파일 누락)", { tarball: x => pack(tarEntries(x).filter((_, i) => i !== 2)) }, "missing_file"],
    ["export-subst(내용 변경)", { tarball: x => pack(tarEntries({ ...x, blobs: new Map([...x.blobs].map(([k, v]) => [k, v.replace("한글", "$Id$")])) })) }, "blob_mismatch"],
  ]) {
    test(`넘어감: ${name}. 로그는 레포 id와 사유 코드뿐이다`, () => expectFallback(options, code, f));
  }

  test("넘어감: 트리 크기 합이 해제 상한이나 보관 상한을 넘으면 묶음을 요청하지 않는다", async () => {
    for (const [path, size, code] of [["src/code.txt", TARBALL_LIMITS.unpacked, "unpacked_too_large"], ["src/code.txt", undefined, "unpacked_too_large"], ["drafts/d.md", TARBALL_LIMITS.kept, "kept_too_large"]]) {
      const x = fixture();
      x.tree.find(e => e.path === path).size = size;
      const gh = await expectFallback({}, code, x);
      assert.equal(count(gh, "/tarball/"), 0);
    }
  });

  test("넘어감: SHA-256 저장소는 묶음을 요청하지 않는다", async () => {
    const gh = await expectFallback({}, "sha256_repo", { ...fixture(), commitSha: "a".repeat(64) });
    assert.equal(count(gh, "/tarball/"), 0);
  });

  for (const [name, options, reason] of [
    ["묶음 요청 401", { onTarball: status(401) }, "github_unauthorized"],
    ["묶음 요청 403", { onTarball: status(403) }, "github_forbidden"],
    ["묶음 요청 404", { onTarball: status(404) }, "github_not_found"],
    ["묶음 요청 429", { onTarball: status(429) }, "github_rate_limited"],
    ["내려받기 429", { tarball: status(429) }, "github_rate_limited"],
  ]) {
    test(`넘어가지 않음: ${name} → ${reason}, 추가 요청 0회`, async () => {
      const gh = fakeGithubWithTarball(single(f), options);
      const out = await run(gh);
      assert.equal(out.coverage["docs-a"].state, "unreachable");
      assert.equal(out.coverage["docs-a"].reason, reason);
      assert.equal(count(gh, "/git/blobs/"), 0);
      assert.deepEqual(logs, []);
      assert.equal(/secret|codeload|ghp_/.test(JSON.stringify(out)), false);
    });
  }

  const untilAbort = init => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  const half = x => pack(tarEntries(x)).subarray(0, 200);
  for (const [name, options] of [
    ["묶음 요청 대기", { onTarball: untilAbort }],
    ["내려받기 응답 대기", { tarball: (_, init) => untilAbort(init) }],
    ["본문을 받는 중 멈춤", { tarball: x => new Response(new ReadableStream({ start: c => c.enqueue(half(x)) })) }],
  ]) {
    test(`넘어가지 않음: ${name} → timeout, 전체 예산 안에서 끝난다`, async () => {
      const gh = fakeGithubWithTarball(single(f), options);
      const t = performance.now();
      const out = await run(gh, { readOptions: { totalBudgetMs: 150 } });
      assert.ok(performance.now() - t < 1500, "예산을 넘겨 기다렸다");
      assert.equal(out.coverage["docs-a"].reason, "timeout");
      assert.equal(count(gh, "/git/blobs/"), 0);
      assert.deepEqual(logs, []);
    });
  }
});

describe("묶음 해석기", () => {
  const body = "본문\n";
  const good = tarEntry(`${ROOT}/a.md`, body);
  const needed = new Map([["a.md", { sha: sha1(`blob ${Buffer.byteLength(body)}\0${body}`), size: Buffer.byteLength(body) }]]);
  const read = (gz, limits = {}) => readTarball(new Response(gz).body, { needed, limits: { ...TARBALL_LIMITS, ...limits } });
  const flip = (buf, at) => { const b = Buffer.from(buf); b[at] ^= 1; return b; };
  const rejects = (gz, code, limits) => assert.rejects(read(gz, limits), e => e.code === code && e.message === code);

  test("정상 묶음과 긴 이름(pax, ustar prefix)을 읽는다", async () => {
    assert.equal((await read(pack([good]))).get("a.md").toString(), body);
    assert.equal((await read(pack([tarEntry("pax", paxRecord("path", `${ROOT}/a.md`), { type: "x" }), tarEntry("short", body)]))).size, 1);
    assert.equal((await read(pack([tarEntry("a.md", body, { prefix: ROOT })]))).size, 1);
  });

  for (const [name, gz, code, limits] of [
    ["gzip 잘림", pack([good]).subarray(0, 60), "bad_gzip"],
    ["gzip 검사합 변조", flip(pack([good]), pack([good]).length - 8), "bad_gzip"],
    ["끝 표시 없음", zlib.gzipSync(good), "truncated"],
    ["본문 중간에서 끝남", zlib.gzipSync(good.subarray(0, 515)), "truncated"],
    ["끝 표시 뒤 데이터", zlib.gzipSync(Buffer.concat([good, TAR_END, good])), "data_after_end"],
    ["본문 변조", pack([flip(good, 512)]), "blob_mismatch"],
    ["크기 다름", pack([tarEntry(`${ROOT}/a.md`, `${body}x`)]), "blob_mismatch"],
    ["머리말 변조", pack([flip(good, 5)]), "bad_header"],
    ["상위 폴더 탈출", pack([good, tarEntry(`${ROOT}/../x.md`)]), "unsafe_path"],
    ["절대 경로", pack([good, tarEntry("/etc/x.md")]), "unsafe_path"],
    ["최상위 폴더 둘", pack([good, tarEntry("other/x.md")]), "multiple_roots"],
    ["필요한 파일이 심볼릭 링크", pack([tarEntry(`${ROOT}/a.md`, "", { type: "2" })]), "needed_not_regular"],
    ["필요한 파일이 하드 링크", pack([tarEntry(`${ROOT}/a.md`, "", { type: "1" })]), "needed_not_regular"],
    ["장치 파일", pack([good, tarEntry(`${ROOT}/dev`, "", { type: "3" })]), "unsupported_type"],
    ["중복 항목", pack([good, good]), "duplicate_entry"],
    ["필요한 파일 없음", pack([tarEntry(`${ROOT}/b.md`)]), "missing_file"],
    ["잘못된 pax", pack([tarEntry("pax", "999 path=x\n", { type: "x" }), good]), "bad_header"],
    ["압축 크기 상한", pack([good]), "packed_too_large", { packed: 50 }],
    ["해제 크기 상한", pack([good]), "unpacked_too_large", { unpacked: 1000 }],
    ["항목 수 상한", pack([good, tarEntry(`${ROOT}/b`)]), "too_many_entries", { entries: 1 }],
    ["pax 크기 상한", pack([tarEntry("pax", paxRecord("comment", "x".repeat(99)), { type: "g" }), good]), "meta_too_large", { meta: 50 }],
  ]) {
    test(`거부한다: ${name} → ${code}`, () => rejects(gz, code, limits));
  }
});

describe("요청 수 (레포 4개, 요청당 상한 200회 안)", () => {
  // 실제 레포와 같은 141개 파일(문서·.gitignore·목록 파일)이 되도록 나눈다.
  const sizes = [36, 35, 35, 35];
  const repoMap = Object.fromEntries(IDS.map((id, i) => {
    const docs = Object.fromEntries(Array.from({ length: sizes[i] - 2 }, (_, n) => [`doc/${n}.md`, `# ${id} ${n}\n`]));
    return [`acme/${id}`, buildRepoFixture({ files: { ".gitignore": "tmp/\n", ...docs } })];
  }));
  const allOk = out => assert.ok(IDS.every(id => out.coverage[id].state === "ok"));

  test("첫 조회 20회, 다시 조회 8회", async () => {
    const gh = fakeGithubWithTarball(repoMap);
    allOk(await run(gh, { repos: REPOS }));
    assert.equal(gh.record.length, 20);
    assert.equal(count(gh, "https://codeload.github.com/"), 4);
    allOk(await run(gh, { repos: REPOS }));
    assert.equal(gh.record.length, 28);
  });

  test("모두 넘어가도 161회로 끝나고, 스위치가 꺼지면 157회다", async () => {
    const gh = fakeGithubWithTarball(repoMap, { tarball: () => new Response("", { status: 500 }) });
    allOk(await run(gh, { repos: REPOS }));
    assert.equal(gh.record.length, 161);
    clearGithubSnapshotCache();
    const off = fakeGithub(repoMap);
    allOk(await run(off, { repos: REPOS, env: ENV }));
    assert.equal(off.record.length, 157);
  });
});
