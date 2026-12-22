// RPL-464 베타 모듈 테스트 러너. server/test/beta-*.test.mjs 를 node --test 로 실행한다.
//
// 왜 필요한가: server/package.json의 test 스크립트는 PR #450과 공유하는 파일이라 이 PR에서 고치지 않는다.
// 대신 이 파일은 scripts/test-*.mjs 패턴이라 scripts/ci/run-all-tests.mjs가 CI에서 자동으로 찾아 실행한다
// (.github/workflows/baseline-all-tests.yml 의 "Run runner self-test and every discovered test" 단계).
//
// RPL-604: beta-knowledge-* 테스트 일부는 @modelcontextprotocol/sdk 등 server/ 의존성을 import한다.
// baseline-all-tests 워크플로는 server/ 의존성을 설치하지 않으므로, 의존성이 없으면 이 러너가
// server/package-lock.json 기준으로 먼저 설치한다. 설치 실패·시간 초과는 오류로 실패하며 건너뛰지 않는다.
//
// 실패 규칙: 파일이 하나도 없거나, 의존성 설치가 실패하거나, 하나라도 실패하면 exit code가 0이 아니다.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const serverDir = resolve(repoRoot, "server");
const serverTestDir = resolve(serverDir, "test");
const pattern = /^beta-.+\.test\.mjs$/;

// run-all-tests.mjs 는 이 파일을 --timeout 300(파일당 300초)으로 자른다. 설치와 테스트를 합쳐
// 그 안에 끝나야 하므로, 전체 예산을 두고 넘으면 시간 초과로 명확히 실패시킨다.
const TOTAL_BUDGET_MS = 270_000;
const INSTALL_TIMEOUT_MS = 180_000;
const startedAt = Date.now();

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

// package.json의 dependencies 중 node_modules에 패키지 루트 package.json이 없는 것을 찾는다.
function missingServerDeps() {
  const pkg = JSON.parse(readFileSync(join(serverDir, "package.json"), "utf8"));
  return Object.keys(pkg.dependencies ?? {}).filter(
    (name) => !existsSync(join(serverDir, "node_modules", name, "package.json")),
  );
}

const files = readdirSync(serverTestDir)
  .filter((name) => pattern.test(name))
  .sort()
  .map((name) => join(serverTestDir, name));

if (files.length === 0) {
  fail(`server/test 아래에 beta-*.test.mjs 파일이 없다: ${serverTestDir}`);
}

console.log(`beta 테스트 ${files.length}개 파일 실행`);
for (const file of files) console.log(`  - ${file.split("/").pop()}`);

const missing = missingServerDeps();
if (missing.length > 0) {
  console.log(`server 의존성이 없다(${missing.join(", ")}). server/package-lock.json 기준으로 설치한다.`);
  const install = spawnSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["ci", "--prefix", "server", "--ignore-scripts", "--no-audit", "--no-fund"],
    {
      cwd: repoRoot,
      stdio: "inherit",
      env: process.env,
      timeout: INSTALL_TIMEOUT_MS,
      killSignal: "SIGKILL",
    },
  );
  if (install.error?.code === "ETIMEDOUT") {
    fail(`npm ci 가 ${INSTALL_TIMEOUT_MS / 1000}초 안에 끝나지 않았다(시간 초과). 테스트를 건너뛰지 않는다.`);
  }
  if (install.error) fail(`npm ci 실행 실패: ${install.error.message}`);
  if (install.signal) fail(`npm ci 가 신호로 종료됨: ${install.signal}`);
  if (install.status !== 0) fail(`npm ci 실패(exit ${install.status}). 테스트를 건너뛰지 않는다.`);
  const stillMissing = missingServerDeps();
  if (stillMissing.length > 0) {
    fail(`npm ci 는 성공했지만 의존성이 아직 없다: ${stillMissing.join(", ")}`);
  }
}

const remainingMs = TOTAL_BUDGET_MS - (Date.now() - startedAt);
if (remainingMs <= 0) fail(`의존성 준비에 전체 예산 ${TOTAL_BUDGET_MS / 1000}초를 모두 썼다. 테스트를 실행하지 않는다.`);

const result = spawnSync(process.execPath, ["--test", ...files], {
  cwd: serverDir,
  stdio: "inherit",
  env: process.env,
  timeout: remainingMs,
  killSignal: "SIGKILL",
});

if (result.error?.code === "ETIMEDOUT") {
  fail(`node --test 가 남은 예산 ${Math.round(remainingMs / 1000)}초 안에 끝나지 않았다(시간 초과).`);
}
if (result.error) {
  fail(`node --test 실행 실패: ${result.error.message}`);
}
if (result.signal) {
  fail(`node --test 가 신호로 종료됨: ${result.signal}`);
}
process.exit(result.status === 0 ? 0 : 1);
