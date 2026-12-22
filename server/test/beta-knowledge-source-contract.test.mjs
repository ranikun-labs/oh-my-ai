// RPL-575: 원천 공통 계약 테스트 중 server/ 쪽 불변식 (node:test). 네트워크를 쓰지 않는다. 가짜 GitHub 픽스처만 쓴다.
// 파일 이름이 beta-*.test.mjs인 이유: CI는 scripts/test-beta-modules.mjs 가 server/test/beta-*.test.mjs 만 찾아 실행한다.
// server/package.json 의 test 목록은 CI에서 실행되지 않으므로(PR #450과 공유), 여기서 CI 연결을 맞춘다.
// scripts/lib 수준 불변식은 scripts/test-knowledge-source-contract.mjs 가 맡는다(server/ 경계 유지).
//
// 적용 불변식 (RPL-573 기준):
//   INV-01 접근 실패는 '결과 없음'이 아니다: 공개 허용 목록 밖 레포·GitHub 401/403 은 coverage.state unreachable 로 나온다.
//   INV-06 허용 목록에 없는 레포는 GitHub를 한 번도 부르지 않는다.
//   INV-09 토큰 값은 응답 전체(JSON)에 나오지 않는다.
//   INV-13 계약에 맞지 않는 출력은 outputErrors 가 걸러낸다(양성 대조 포함).
// coverage.state 5종 범위와 coverage 6개 필드는 v2 계약(contracts/knowledge-resolve.schema.json output.coverage)이 강제한다. 추가 속성은 거부한다(INV-13).
// NOT_RUN: app.mjs 의 validateOutput 차단 분기(createMcpServer 경로)는 MCP SDK 설치가 필요해 여기서 띄우지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { outputErrors, runKnowledgeResolve } from "../src/tools/knowledge-resolve.mjs";
import { buildRepoFixture, fakeGithub } from "./fixtures/fake-github.mjs";

const REPOS = [{ id: "docs-a", remote: "https://github.com/acme/docs-a", branch: "main" }];
const FILES = {
  "README.md": "# docs\n",
  "adr/ADR-0001-x.md": "---\nid: ADR-0001\nstatus: accepted\n---\n# ADR-0001 x\n",
};
const DUMMY_TOKEN = "dummy-token-value";
const ALLOW = { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: "acme/docs-a" };

async function run(env, { faults = {}, record = [] } = {}) {
  const gh = fakeGithub({ "acme/docs-a": buildRepoFixture({ files: FILES }) }, { faults, record });
  const out = await runKnowledgeResolve({ topic: "ADR" }, { repos: REPOS, env, fetchImpl: gh.fetchImpl, readOptions: { timeoutMs: 200 } });
  return out;
}

describe("RPL-575 server 원천 계약", () => {
  test("INV-13 정상 출력은 계약을 통과하고, 필수 키가 깨진 출력은 걸러진다", async () => {
    // 근거: server/src/tools/knowledge-resolve.mjs outputErrors. server/src/app.mjs:163 이 같은 함수로 응답 전달 여부를 정한다.
    const out = await run(ALLOW);
    assert.deepEqual(outputErrors(out), [], "정상 출력이 거부됐다(양성 대조 실패)");
    const bad = structuredClone(out);
    bad.results = [{ repo: "docs-a" }];
    assert.ok(outputErrors(bad).length > 0, "results 항목 필수 키 위반이 걸러지지 않았다");
    const missing = structuredClone(out);
    delete missing.coverage;
    assert.ok(outputErrors(missing).length > 0, "필수 키 누락이 걸러지지 않았다");
  });

  test("INV-13 coverage.state가 5종 밖이면 계약이 걸러낸다(v2 스키마, CLI 전용 값 포함)", async () => {
    const out = await run(ALLOW);
    for (const state of ["not-a-real-state", "offline", "stale_clone", "remote_mismatch"]) {
      const bad = structuredClone(out);
      bad.coverage["docs-a"].state = state;
      assert.ok(outputErrors(bad).length > 0, `${state} 가 걸러지지 않았다`);
    }
  });

  test("INV-06 허용 목록이 비어 있으면 GitHub를 한 번도 부르지 않는다", async () => {
    // 근거: server/src/tools/knowledge-resolve.mjs:94 허용 목록 검사(repo_not_allowed)가 GitHub 호출 전에 온다.
    const record = [];
    const out = await run({}, { record });
    assert.equal(record.length, 0, "허용 목록 밖인데 GitHub를 불렀다");
    assert.equal(out.coverage["docs-a"].reason, "repo_not_allowed");
    assert.equal(out.coverage["docs-a"].state, "unreachable");
  });

  test("INV-01 GitHub 403은 결과 없음이 아니라 unreachable 로 나온다", async () => {
    // 근거: server/src/tools/knowledge-resolve.mjs resolveOne 의 catch 가 GithubReadError.state 를 coverage 로 옮긴다. 고정 문구 '문서 없음 아님'.
    const out = await run(ALLOW, { faults: { "/repos/acme/docs-a/git/ref/": { status: 403, body: "{}" } } });
    assert.equal(out.coverage["docs-a"].state, "unreachable");
    assert.equal(out.coverage["docs-a"].reason, "github_forbidden");
    assert.deepEqual(out.results, []);
    assert.match(out.note, /결과 없음 ≠ 문서 없음/);
  });

  test("INV-09 토큰 값은 응답 전체 JSON에 나오지 않는다 (GitHub 401 본문에 토큰을 실어도)", async () => {
    // 근거: server/src/tools/knowledge-resolve.mjs:185 토큰은 환경변수에서만 읽고, 응답에는 고정 문구만 넣는다. knowledge-github.mjs:39 고정 문구.
    const env = { ...ALLOW, OHMYAI_GITHUB_TOKEN: DUMMY_TOKEN };
    const out = await run(env, { faults: { "/repos/acme/docs-a/git/ref/": { status: 401, body: `{"message":"${DUMMY_TOKEN}"}` } } });
    assert.equal(out.coverage["docs-a"].reason, "github_unauthorized");
    assert.ok(!JSON.stringify(out).includes(DUMMY_TOKEN), "응답 JSON에 토큰 값이 있다");
  });
});
