// RPL-464 베타 모듈 테스트 러너. server/test/beta-*.test.mjs 를 node --test 로 실행한다.
//
// 왜 필요한가: scripts/test-*.mjs 패턴이라 scripts/ci/run-all-tests.mjs가 CI에서 자동으로 찾아 실행한다
// (.github/workflows/baseline-all-tests.yml 의 "Run runner self-test and every discovered test" 단계).
// 나머지 server/test 파일은 scripts/test-server-modules.mjs 가 맡는다(RPL-617).
//
// RPL-604: server/ 의존성이 없으면 server/package-lock.json 기준으로 먼저 설치한다.
// 설치 실패·시간 초과는 오류로 실패하며 건너뛰지 않는다.
//
// 실패 규칙은 scripts/lib/server-test-runner.mjs 에 있다(파일 0개, 파일별 시험 0건, skip, 실패, 시간 초과 등).
// --list: 맡은 파일 목록만 JSON으로 출력한다. test-server-modules.mjs 가 빠진 파일이 없는지 확인할 때 쓴다.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exitWith, findTestFiles, runServerTests } from "./lib/server-test-runner.mjs";

// 이름은 시험이지만 시험이 없는 도우미. 시험이 생기거나 파일이 사라지면 러너가 실패해 목록을 정리하게 한다.
const HELPER_FILES = [
  { file: "beta-numeric-conditions.test.mjs", reason: "다른 beta 시험이 import하는 fake DynamoDB 도우미" },
];

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const files = findTestFiles(join(repoRoot, "server", "test")).filter((file) => /^beta-[^/]+\.test\.mjs$/.test(file));

if (process.argv.includes("--list")) {
  console.log(JSON.stringify(files));
} else {
  exitWith(runServerTests({ label: "beta 시험", repoRoot, files, helperFiles: HELPER_FILES }));
}
