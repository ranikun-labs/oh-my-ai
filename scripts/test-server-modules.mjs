// RPL-617 server/test 중 beta-* 가 아닌 시험 파일 전부를 실행한다.
//
// 왜 필요한가: CI는 beta-*.test.mjs 만 돌려서 로그인·연결 해제·배포 패키지 시험이 깨져도 아무도 몰랐다.
// scripts/test-*.mjs 패턴이라 scripts/ci/run-all-tests.mjs 가 자동으로 찾아 필수 검사 안에서 실행한다.
// 새 시험 파일은 등록하지 않아도 실행된다. 실행 전에 beta 러너가 실제로 맡은 목록과 합쳐 전체와 같은지 확인한다.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exitWith, findTestFiles, partitionErrors, runServerTests } from "./lib/server-test-runner.mjs";

// 실제 엔진이 필요한 묶음. 엔드포인트(OAUTH_DDB_LOCAL_ENDPOINT)를 설정한 채 이 러너를 돌리면 건너뛰지 않으므로 실패한다.
const DDB_LOCAL_REASON = "CI에는 DynamoDB Local이 없어 건너뜀, 원자성은 로컬에서만 확인: "
  + "OAUTH_DDB_LOCAL_SRC=<DynamoDB Local 설치 폴더> node server/test/support/run-ddb-local.mjs --require";
const DDB_LOCAL_SUITES = [
  "DynamoDB Local: 해제 마커 분기 h1–h3 (단일 조건부 쓰기, 단조성)",
  "DynamoDB Local: 해제끼리 동시 실행",
  "DynamoDB Local: 해제와 재동의 동시 실행",
  "가짜 저장소와 실제 엔진의 같은 시나리오 결과 비교",
  "DynamoDB Local: 해제와 Grant 발급 (제품 경로)",
  "DynamoDB Local: 재시도 소진(unsettled) 경로 강제 충돌",
  "DynamoDB Local: 묘비·옛 동의·발급 마커 조건",
];

// 건너뛰어도 되는 시험. 실제 건너뜀과 정확히 같아야 한다(늘어도, 사라져도 실패).
const ALLOWED_SKIPS = [
  {
    file: "oauth-assembly.test.mjs",
    name: "NOT_RUN: /authorize → 로그인·동의 화면 → code 발급의 HTTP 흐름(Identity Bridge 연결 전)",
    reason: "Identity Bridge 연결 전이라 HTTP 흐름을 실행할 수 없다",
  },
  {
    file: "oauth-assembly.test.mjs",
    name: "NOT_RUN: 외부 MCP 클라이언트의 Origin 판정(request-guard)과 OAuth Lambda 판정이 같은 요청에서 같은 결과인지는 실제 요청 경로 통합으로 검증하지 않았다. Origin 403 자체는 위 테스트에서 검증한다",
    reason: "실제 요청 경로 통합 환경이 필요하다",
  },
  ...DDB_LOCAL_SUITES.map((name) => ({ file: "oauth-ddb-local-atomicity.test.mjs", name, reason: DDB_LOCAL_REASON })),
];

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const all = findTestFiles(join(repoRoot, "server", "test"));
const files = all.filter((file) => !(file.startsWith("beta-") && !file.includes("/")));

const listed = spawnSync(process.execPath, [join(here, "test-beta-modules.mjs"), "--list"], { encoding: "utf8", timeout: 30_000 });
if (listed.status !== 0) exitWith([`beta 러너의 목록을 읽지 못했다: ${listed.stderr || listed.error?.message}`]);
const betaFiles = JSON.parse(listed.stdout);
const errors = partitionErrors(all, betaFiles, files);
if (errors.length > 0) exitWith(errors);

console.log(`server/test 시험 파일 ${all.length}개 = beta ${betaFiles.length}개 + 이 러너 ${files.length}개`);
exitWith(runServerTests({ label: "server 시험(beta 제외)", repoRoot, files, allowedSkips: ALLOWED_SKIPS }));
