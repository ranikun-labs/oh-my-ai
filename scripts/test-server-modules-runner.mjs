// RPL-617 server/test 러너 자체 시험. 임시 저장소에 러너를 복사해 실제 명령으로 돌리고,
// 시험이 빠지거나 돌지 않은 상황이 성공으로 보이지 않는지 확인한다. 네트워크를 쓰지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { partitionErrors, runServerTests } from "./lib/server-test-runner.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PASS = 'import test from "node:test";\ntest("통과", () => {});\n';
const RUNNER = "test-server-modules.mjs";
const BETA = "test-beta-modules.mjs";
// 허용된 건너뜀 이름은 실제 시험 원문에서 가져온다. 원문과 러너 목록이 어긋나면 "정상" 시험이 실패한다.
const SKIPS = readFileSync(join(here, "..", "server", "test", "oauth-assembly.test.mjs"), "utf8")
  .split("\n").filter((line) => /^\s*test\.skip\(/.test(line)).join("\n");
// DynamoDB Local 묶음도 이름을 원문에서 가져와, 엔진이 없는 CI처럼 묶음 전체를 건너뛰게 한다.
const DDB = "oauth-ddb-local-atomicity.test.mjs";
const DDB_SKIPS = [...readFileSync(join(here, "..", "server", "test", DDB), "utf8").matchAll(/^describe\(("[^"]+"), \{ skip: SKIP \}/gm)]
  .map(([, name]) => `describe(${name}, { skip: "엔진 없음" }, () => { test("안", () => {}); });`).join("\n");

function makeRepo(t, files = {}, pkg = {}) {
  const root = mkdtempSync(join(tmpdir(), "server-runner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts", "lib"), { recursive: true });
  for (const rel of [RUNNER, BETA, "lib/server-test-runner.mjs", "lib/server-test-events.mjs"]) {
    cpSync(join(here, rel), join(root, "scripts", rel));
  }
  const all = {
    "beta-a.test.mjs": PASS, "beta-numeric-conditions.test.mjs": "export const helper = 1;\n",
    "b.test.mjs": PASS, "oauth-assembly.test.mjs": `${PASS}${SKIPS}\n`,
    [DDB]: `import { describe } from "node:test";\n${PASS}${DDB_SKIPS}\n`, ...files,
  };
  for (const [name, body] of Object.entries(all)) {
    if (body === null) continue;
    const file = join(root, "server", "test", name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  writeFileSync(join(root, "server", "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0", ...pkg }));
  return root;
}

function run(root, script = RUNNER) {
  const env = { ...process.env, GITHUB_STEP_SUMMARY: join(root, "summary.md") };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [join(root, "scripts", script)], { encoding: "utf8", env, timeout: 60_000 });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function assertFails(result, pattern) {
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, pattern);
}

test("정상: 하위 폴더까지 실행하고 파일·시험 수를 출력과 작업 요약에 남긴다", (t) => {
  const root = makeRepo(t, { "sub/beta-c.test.mjs": PASS });
  const result = run(root);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /시험 파일 6개 = beta 2개 \+ 이 러너 4개/);
  assert.match(result.output, /sub\/beta-c\.test\.mjs: 실행 1, 통과 1/);
  assert.match(readFileSync(join(root, "summary.md"), "utf8"), /파일 4\/4개, 시험 6건 \(통과 4, 실패 0, 건너뜀 2/);
  assert.equal(run(root, BETA).status, 0);
});

const EMPTY = /b\.test\.mjs: (파일별 요약이 없다|실제로 실행된 시험이 0건)/;
const BAD_FILES = [
  ["시험이 없는 파일", "const a = 1;\n", EMPTY],
  ["빈 묶음만 있는 파일", 'import { describe } from "node:test";\ndescribe("빈 묶음", () => {});\n', EMPTY],
  ["도중에 정상 종료해 나머지 시험을 버린 파일", `${PASS}test("끝냄", async () => { await 1; process.exit(0); });\ntest("못 돎", () => {});\n`, EMPTY],
  ["실패", `${PASS}test("깨짐", () => { throw new Error("원인"); });\n`, /실패: b\.test\.mjs :: 깨짐 — 원인/],
  ["신호로 죽은 파일", 'process.kill(process.pid, "SIGKILL");\n', /b\.test\.mjs/],
  ["새 skip", `${PASS}test.skip("새 건너뜀", () => {});\n`, /허용 목록에 없는 건너뜀\(skip\): b\.test\.mjs :: 새 건너뜀/],
  ["실행 중 skip", `${PASS}test("조건부", (t) => t.skip("도구 없음"));\n`, /허용 목록에 없는 건너뜀\(skip\): b\.test\.mjs :: 조건부/],
  ["묶음 skip", `import { describe } from "node:test";\n${PASS}describe.skip("묶음", () => { test("안", () => {}); });\n`, /허용 목록에 없는 건너뜀\(skip\): b\.test\.mjs :: 묶음/],
  ["새 todo", `${PASS}test.todo("나중에");\n`, /허용 목록에 없는 todo: b\.test\.mjs :: 나중에/],
];
for (const [name, body, pattern] of BAD_FILES) {
  test(`실패해야 함: ${name}`, (t) => assertFails(run(makeRepo(t, { "b.test.mjs": body })), pattern));
}

test("실패해야 함: beta 러너도 시험 0건과 skip을 막는다", (t) => {
  assertFails(run(makeRepo(t, { "beta-a.test.mjs": "const a = 1;\n" }), BETA), /beta-a\.test\.mjs: 파일별 요약이 없다/);
  assertFails(run(makeRepo(t, { "beta-a.test.mjs": `${PASS}test.skip("x", () => {});\n` }), BETA), /허용 목록에 없는 건너뜀/);
});

test("실패해야 함: 도우미 목록이 실제와 다르다", (t) => {
  assertFails(run(makeRepo(t, { "beta-numeric-conditions.test.mjs": PASS }), BETA), /도우미 목록에 있지만 시험이 있다/);
  assertFails(run(makeRepo(t, { "beta-numeric-conditions.test.mjs": null }), BETA), /도우미 목록에 있지만 파일이 없다/);
});

test("실패해야 함: 허용한 건너뜀이 사라지면 목록을 정리하게 한다", (t) => {
  assertFails(run(makeRepo(t, { "oauth-assembly.test.mjs": PASS })), /건너뛰지 않은 시험\(목록 정리 필요\)/);
});

test("실패해야 함: 맡은 파일이 0개", (t) => {
  assertFails(run(makeRepo(t, { "b.test.mjs": null, "oauth-assembly.test.mjs": null, [DDB]: null })), /실행할 시험 파일이 없다/);
  assertFails(run(makeRepo(t, { "beta-a.test.mjs": null, "beta-numeric-conditions.test.mjs": null }), BETA), /실행할 시험 파일이 없다/);
});

test("실패해야 함: 어느 러너도 맡지 않은 파일", (t) => {
  // beta- 로 시작하지만 확장자가 달라 beta 러너가 고르지 않는 파일.
  assertFails(run(makeRepo(t, { "beta-x.test.cjs": "" })), /어느 러너도 맡지 않은 시험 파일: beta-x\.test\.cjs/);
  assert.deepEqual(partitionErrors(["a", "b"], ["a"], ["a", "c"]), [
    "server/test 에 없는 파일을 맡았다: c", "러너가 겹쳐 맡은 시험 파일: a", "어느 러너도 맡지 않은 시험 파일: b",
  ]);
});

test("실패해야 함: 의존성 설치 실패(잠금 파일이 없어 npm ci 가 바로 거부한다)", (t) => {
  assertFails(run(makeRepo(t, {}, { dependencies: { "no-such-dependency": "1.0.0" } })), /npm ci 실패/);
});

test("실패해야 함: 시간 초과", (t) => {
  const root = makeRepo(t, { "b.test.mjs": 'import test from "node:test";\ntest("느림", () => new Promise((r) => setTimeout(r, 6000)));\n' });
  const errors = runServerTests({ label: "시간 초과", repoRoot: root, files: ["b.test.mjs"], budgetMs: 1500 });
  assert.match(errors.join("\n"), /시간 초과/);
});
