// RPL-464 베타 모듈 테스트 러너. server/test/beta-*.test.mjs 를 node --test 로 실행한다.
//
// 왜 필요한가: server/package.json의 test 스크립트는 PR #450과 공유하는 파일이라 이 PR에서 고치지 않는다.
// 대신 이 파일은 scripts/test-*.mjs 패턴이라 scripts/ci/run-all-tests.mjs가 CI에서 자동으로 찾아 실행한다
// (.github/workflows/baseline-all-tests.yml 의 "Run runner self-test and every discovered test" 단계).
//
// 실패 규칙: 파일이 하나도 없거나, 하나라도 실패하면 exit code가 0이 아니다.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const serverTestDir = resolve(here, "..", "server", "test");
const pattern = /^beta-.+\.test\.mjs$/;

const files = readdirSync(serverTestDir)
  .filter((name) => pattern.test(name))
  .sort()
  .map((name) => join(serverTestDir, name));

if (files.length === 0) {
  console.error(`::error::server/test 아래에 beta-*.test.mjs 파일이 없다: ${serverTestDir}`);
  process.exit(1);
}

console.log(`beta 테스트 ${files.length}개 파일 실행`);
for (const file of files) console.log(`  - ${file.split("/").pop()}`);

const result = spawnSync(process.execPath, ["--test", ...files], {
  cwd: resolve(here, "..", "server"),
  stdio: "inherit",
  env: process.env,
});

if (result.error) {
  console.error(`::error::node --test 실행 실패: ${result.error.message}`);
  process.exit(1);
}
if (result.signal) {
  console.error(`::error::node --test 가 신호로 종료됨: ${result.signal}`);
  process.exit(1);
}
process.exit(result.status === 0 ? 0 : 1);
