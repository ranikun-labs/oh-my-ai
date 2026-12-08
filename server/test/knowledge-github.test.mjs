// RPL-357 3단계: GitHub 읽기 어댑터 테스트 (node:test). 네트워크 없이 가짜 fetch 픽스처만 쓴다.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MAX_REQUESTS, DEFAULT_TIMEOUT_MS, DEFAULT_TOTAL_BUDGET_MS, GithubReadError, clearGithubSnapshotCache,
  compileGitignore, githubSnapshotCacheStats, isGitignored, parseGithubRemote, readGithubSnapshot,
} from "../../scripts/lib/knowledge-github.mjs";
import { MANIFEST_FILE } from "../../scripts/lib/knowledge-core.mjs";
import { buildRepoFixture, fakeGithub } from "./fixtures/fake-github.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SPEC = { id: "docs-a", remote: "https://github.com/acme/docs-a", branch: "main" };
const BASE_FILES = {
  "README.md": "# docs\n",
  "adr/ADR-0001-x.md": "---\nid: ADR-0001\nstatus: accepted\n---\n# ADR-0001 x\n",
};

// 캐시는 모듈 범위라 테스트마다 비운다(같은 픽스처 SHA가 다른 테스트의 결과를 가리지 않도록).
beforeEach(() => clearGithubSnapshotCache());

async function expectFail(promise, reason) {
  await assert.rejects(promise, err => {
    assert.ok(err instanceof GithubReadError, `GithubReadError 가 아니다: ${err?.name} ${err?.message}`);
    assert.equal(err.reason, reason);
    return true;
  });
}

const repoWith = (overrides = {}) => buildRepoFixture({ files: BASE_FILES, ...overrides });

describe("정상 읽기: 고정 SHA와 원천 인터페이스", () => {
  test("헤드 SHA를 고정하고, 목록·읽기·존재 확인이 그 커밋 기준이다", async () => {
    const fx = repoWith();
    const gh = fakeGithub({ "acme/docs-a": fx });
    const { sha, source } = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl });
    assert.equal(sha, fx.commitSha);
    assert.deepEqual(source.listMarkdown(), ["README.md", "adr/ADR-0001-x.md"]);
    assert.equal(source.readFile("adr/ADR-0001-x.md"), BASE_FILES["adr/ADR-0001-x.md"]);
    assert.equal(source.exists(MANIFEST_FILE), true);
    assert.equal(source.exists("nope.md"), false);
    assert.equal(source.isIgnored("README.md"), false);
    assert.ok(gh.record.every(r => r.method === "GET"), "GET 외 호출이 있다");
    assert.ok(gh.record.some(r => r.url.includes(`/git/commits/${fx.commitSha}`)), "고정한 커밋을 읽지 않았다");
  });

  test("SKIP 디렉터리의 .md는 목록에 없고, 심볼릭 링크는 건너뛰며 그 blob을 받지 않는다", async () => {
    const fx = buildRepoFixture({
      files: { ...BASE_FILES, "templates/T.md": "# t\n", "source-inputs/raw.md": "# r\n" },
      symlinks: ["link.md"],
    });
    const gh = fakeGithub({ "acme/docs-a": fx });
    const { source } = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl });
    assert.deepEqual(source.listMarkdown(), ["README.md", "adr/ADR-0001-x.md"]);
    assert.equal(source.exists("link.md"), false, "심볼릭 링크는 파일로 보지 않는다");
    const linkSha = fx.tree.find(t => t.path === "link.md").sha;
    assert.equal(gh.record.some(r => r.url.endsWith(`/git/blobs/${linkSha}`)), false, "링크 blob을 요청했다");
  });
});

describe("실패 모드 (fail-closed)", () => {
  test("트리 truncated → tree_truncated (structure_error)", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith({ truncated: true }) });
    await expectFail(readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl }), "tree_truncated");
  });

  test("403 → github_forbidden (unreachable), 'documents none'로 결론 내지 않는 고정 문구", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith() }, { faults: { "/repos/acme/docs-a/git/ref/": { status: 403, body: "{}" } } });
    const err = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl }).catch(e => e);
    assert.equal(err.reason, "github_forbidden");
    assert.equal(err.state, "unreachable");
    assert.match(err.message, /문서 없음.*아니다/);
  });

  test("401 → github_unauthorized (unreachable, 토큰 설정 안내), 메시지·문자열에 토큰이 없다", async () => {
    const token = "ghp_FAKE_TOKEN_VALUE_FOR_TEST_ONLY_0123456789";
    const gh = fakeGithub({ "acme/docs-a": repoWith() }, { faults: { "/repos/acme/docs-a/git/ref/": { status: 401, body: "{}" } } });
    const err = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl, token }).catch(e => e);
    assert.ok(err instanceof GithubReadError);
    assert.equal(err.reason, "github_unauthorized");
    assert.equal(err.state, "unreachable");
    assert.match(err.message, /인증.*401/);
    assert.equal(err.message.includes(token), false, "오류 메시지에 토큰이 들어갔다");
    assert.equal(String(err).includes(token), false, "오류 문자열에 토큰이 들어갔다");
    assert.equal(gh.record.filter(r => r.url.includes("/git/ref/")).length, 1, "401은 재시도하지 않는다");
  });

  test("403 + x-ratelimit-remaining 0 → github_rate_limited, 재설정 시각 보존", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith() }, {
      faults: { "/repos/acme/docs-a/git/ref/": { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" } } },
    });
    const err = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl }).catch(e => e);
    assert.equal(err.reason, "github_rate_limited");
    assert.equal(err.retryAt, new Date(1800000000 * 1000).toISOString());
  });

  test("429 → github_rate_limited, 자동 재시도 없이 한 번만 호출", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith() }, { faults: { "/repos/acme/docs-a/git/ref/": { status: 429 } } });
    await expectFail(readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl }), "github_rate_limited");
    assert.equal(gh.record.filter(r => r.url.includes("/git/ref/")).length, 1);
  });

  test("404(브랜치 없음) → github_not_found", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith({ branch: "other" }) });
    await expectFail(readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl }), "github_not_found");
  });

  test("5xx → github_unavailable", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith() }, { faults: { "/repos/acme/docs-a/git/ref/": { status: 502 } } });
    await expectFail(readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl }), "github_unavailable");
  });

  test("요청 시간 초과 → timeout (unreachable)", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith() }, { faults: { "/repos/acme/docs-a/git/commits/": { hang: true } } });
    await expectFail(readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl, timeoutMs: 30 }), "timeout");
  });

  test("네트워크 오류 → network_error (unreachable)", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith() }, { faults: { "/repos/acme/docs-a/git/ref/": { networkError: true } } });
    await expectFail(readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl }), "network_error");
  });

  test("본문이 JSON이 아니면 github_unexpected", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith() }, { faults: { "/repos/acme/docs-a/git/ref/": { status: 200, body: "<html>" } } });
    await expectFail(readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl }), "github_unexpected");
  });

  test("하위 디렉터리 .gitignore가 있으면 nested_gitignore (structure_error)", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith({ files: { ...BASE_FILES, "adr/.gitignore": "*.tmp\n" } }) });
    const err = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl }).catch(e => e);
    assert.equal(err.reason, "nested_gitignore");
    assert.equal(err.state, "structure_error");
  });

  test("해석 못 하는 루트 .gitignore 패턴(부정 !)은 gitignore_unsupported", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith({ files: { ...BASE_FILES, ".gitignore": "*.md\n!README.md\n" } }) });
    await expectFail(readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl }), "gitignore_unsupported");
  });

  test("문서 수 상한 초과 → too_large (structure_error)", async () => {
    const files = { ...BASE_FILES };
    for (let i = 0; i < 301; i++) files[`spec/s${i}.md`] = "# s\n";
    const gh = fakeGithub({ "acme/docs-a": repoWith({ files, manifest: "missing" }) });
    await expectFail(readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl }), "too_large");
  });

  test("크기를 모르는 .md 항목은 0으로 세지 않고 too_large (fail-closed)", async () => {
    const fx = repoWith();
    const entry = fx.tree.find(t => t.path === "README.md");
    delete entry.size;
    const gh = fakeGithub({ "acme/docs-a": fx });
    await expectFail(readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl }), "too_large");
  });

  test("호출당 GET 상한을 넘으면 too_large, 그 이상 GET은 보내지 않는다", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith() });
    await expectFail(readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl, maxRequests: 3 }), "too_large");
    assert.equal(gh.record.length, 3);
  });

  test("GitHub가 아닌 remote는 unsupported_remote (구조 오류, 요청 없음)", async () => {
    const gh = fakeGithub({});
    await expectFail(readGithubSnapshot({ ...SPEC, remote: "https://example.com/a/b" }, { fetchImpl: gh.fetchImpl }), "unsupported_remote");
    assert.equal(gh.record.length, 0);
  });
});

describe(".gitignore 최소 해석", () => {
  test("끝 /, 앞 /, 이름 패턴, 중간 * 를 git 규칙대로 적용한다", () => {
    const rules = compileGitignore("# 주석\n\n*.tmp.md\nbuild/\n/root-only.md\ndrafts/x*.md\n");
    assert.equal(isGitignored(rules, "a/b/c.tmp.md"), true);
    assert.equal(isGitignored(rules, "build/x.md"), true, "무시된 디렉터리 안의 파일");
    assert.equal(isGitignored(rules, "sub/build/x.md"), true);
    assert.equal(isGitignored(rules, "build"), false, "dirOnly 패턴은 파일 이름에 맞지 않는다");
    assert.equal(isGitignored(rules, "root-only.md"), true);
    assert.equal(isGitignored(rules, "sub/root-only.md"), false, "앞 / 패턴은 루트 기준만");
    assert.equal(isGitignored(rules, "drafts/x1.md"), true);
    assert.equal(isGitignored(rules, "drafts/y.md"), false);
  });

  test("ignored 문서는 원천 목록에는 있고 isIgnored로 걸러진다(코어 계약)", async () => {
    const fx = repoWith({ files: { ...BASE_FILES, ".gitignore": "drafts/\n", "drafts/d.md": "---\nid: DRAFT-1\n---\n# d\n" } });
    const gh = fakeGithub({ "acme/docs-a": fx });
    const { source } = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl });
    assert.ok(source.listMarkdown().includes("drafts/d.md"));
    assert.equal(source.isIgnored("drafts/d.md"), true);
    assert.equal(source.isIgnored("adr/ADR-0001-x.md"), false);
  });
});

describe("토큰·호출 제한", () => {
  test("토큰이 있으면 Authorization 헤더로만 보내고, 실패 메시지·응답에 토큰이 나오지 않는다", async () => {
    const token = "ghp_TESTTOKEN_do_not_leak_0001";
    const gh = fakeGithub({ "acme/docs-a": repoWith() }, {
      faults: { "/repos/acme/docs-a/git/ref/": { status: 403, body: `Bad credentials ${token}`, headers: { "x-echo": token } } },
    });
    const err = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl, token }).catch(e => e);
    assert.equal(gh.record[0].headers.Authorization, `Bearer ${token}`);
    assert.equal(String(err.message).includes(token), false);
    assert.equal(JSON.stringify(err).includes(token), false);
    assert.equal(String(err.stack ?? "").includes(token), false);
  });

  test("토큰이 없으면 Authorization 헤더를 보내지 않는다", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith() });
    await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl, token: "" });
    assert.equal("Authorization" in gh.record[0].headers, false);
  });

  test("호출은 GET만 한다 (정상 경로 전체)", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith() });
    await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl });
    assert.ok(gh.record.length > 0);
    assert.deepEqual([...new Set(gh.record.map(r => r.method))], ["GET"]);
  });

  test("어댑터 소스에 쓰기 HTTP 메서드나 쓰기 엔드포인트 경로가 없다", () => {
    const src = fs.readFileSync(path.resolve(here, "..", "..", "scripts", "lib", "knowledge-github.mjs"), "utf8");
    assert.equal(/method\s*:\s*["'](?!GET["'])[A-Z]+["']/.test(src), false, "GET 이외 method 지정이 있다");
    for (const word of ["POST", "PATCH", "PUT", "DELETE", "/git/refs", "/merge", "/pulls"]) {
      assert.equal(src.includes(word), false, `쓰기 관련 문자열 발견: ${word}`);
    }
  });
});

describe("캐시와 호출 수 (같은 SHA)", () => {
  test("같은 SHA 두 번째 호출은 ref 조회 1회만 하고 트리·blob은 다시 받지 않는다", async () => {
    const fx = repoWith();
    const gh = fakeGithub({ "acme/docs-a": fx });
    const first = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl });
    const n1 = gh.record.length;
    const second = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl });
    const later = gh.record.slice(n1);
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(second.sha, first.sha);
    assert.equal(later.length, 1, `두 번째 호출 GET 수: ${later.length}`);
    assert.ok(later[0].url.includes("/git/ref/heads/main"));
    assert.equal(second.source.readFile("adr/ADR-0001-x.md"), BASE_FILES["adr/ADR-0001-x.md"]);
    assert.ok(githubSnapshotCacheStats().entries >= 1);
  });

  test("커밋 SHA가 바뀌면 캐시를 쓰지 않고 다시 읽는다", async () => {
    const gh1 = fakeGithub({ "acme/docs-a": repoWith() });
    await readGithubSnapshot(SPEC, { fetchImpl: gh1.fetchImpl });
    const gh2 = fakeGithub({ "acme/docs-a": repoWith({ branch: "main", files: { ...BASE_FILES, "README.md": "# changed\n" } }) });
    const r = await readGithubSnapshot(SPEC, { fetchImpl: gh2.fetchImpl });
    assert.equal(r.cached, false);
    assert.ok(gh2.record.some(x => x.url.includes("/git/trees/")));
  });

  test("토큰 범위가 다르면 캐시를 공유하지 않는다", async () => {
    const gh = fakeGithub({ "acme/docs-a": repoWith() });
    await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl, token: "tok-one-aaaaaaaa" });
    const n1 = gh.record.length;
    const r = await readGithubSnapshot(SPEC, { fetchImpl: gh.fetchImpl, token: "tok-two-bbbbbbbb" });
    assert.equal(r.cached, false);
    assert.ok(gh.record.length - n1 > 1);
  });
});

describe("기본 예산 (람다 제한시간 안에 들어가야 한다)", () => {
  test("요청별 시간과 호출 전체 예산이 람다 FUNCTION_TIMEOUT 보다 작다", () => {
    const script = fs.readFileSync(path.resolve(here, "..", "deploy", "lambda-pilot.sh"), "utf8");
    const m = /^FUNCTION_TIMEOUT=(\d+)/m.exec(script);
    assert.ok(m, "FUNCTION_TIMEOUT 을 스크립트에서 읽지 못했다");
    const limitMs = Number(m[1]) * 1000;
    assert.ok(DEFAULT_TOTAL_BUDGET_MS < limitMs, `예산 ${DEFAULT_TOTAL_BUDGET_MS} >= 제한 ${limitMs}`);
    assert.ok(DEFAULT_TIMEOUT_MS < DEFAULT_TOTAL_BUDGET_MS);
    assert.ok(DEFAULT_MAX_REQUESTS >= 141, "4개 레포 콜드 호출(실측 141회)이 상한에 걸린다");
  });
});

describe("원격 주소 파싱", () => {
  test("'.'·'..' 이름은 거부한다", () => {
    assert.equal(parseGithubRemote("https://github.com/../docs"), null);
    assert.equal(parseGithubRemote("https://github.com/acme/."), null);
    assert.equal(parseGithubRemote("https://github.com/acme/.."), null);
  });

  test("github.com owner/repo만 받는다", () => {
    assert.deepEqual(parseGithubRemote("https://github.com/acme/docs-a.git"), { owner: "acme", repo: "docs-a" });
    assert.equal(parseGithubRemote("git@github.com:acme/docs-a.git"), null);
    assert.equal(parseGithubRemote("https://example.com/acme/docs-a"), null);
    assert.equal(parseGithubRemote("https://github.com/acme/../x"), null);
  });
});
