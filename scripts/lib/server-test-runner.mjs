// RPL-617 server/test 러너 공용 모듈. scripts/test-beta-modules.mjs 와 scripts/test-server-modules.mjs 가 쓴다.
//
// "실패하지 않음"이 아니라 "맡은 파일의 시험이 실제로 돌았음"을 성공 조건으로 본다.
// node --test 는 시험이 없는 파일이나 도중에 process.exit(0)으로 끝난 파일도 통과로 센다.
// 그래서 종료 코드에 더해 파일별 요약(test:summary)이 있고 실행 수가 1 이상인지 확인한다.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// run-all-tests.mjs 는 파일당 300초로 자른다. 설치 대기·설치·시험을 합쳐 그 안에 명확한 이유로 실패하게 한다.
const TOTAL_BUDGET_MS = 270_000;
const INSTALL_TIMEOUT_MS = 180_000;
const TEST_FILE = /\.test\.[cm]?js$/;
const REPORTER = fileURLToPath(new URL("./server-test-events.mjs", import.meta.url));

// testDir 아래(하위 폴더 포함) 시험 파일을 testDir 기준 상대 경로로 돌려준다.
export function findTestFiles(testDir) {
  return readdirSync(testDir, { withFileTypes: true, recursive: true })
    .filter((entry) => !entry.isDirectory() && TEST_FILE.test(entry.name))
    .map((entry) => relative(testDir, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
}

// 두 러너가 맡은 목록이 전체와 정확히 같은지 본다. 빠짐·겹침·없는 파일을 오류로 돌려준다.
export function partitionErrors(all, ...parts) {
  const counts = new Map(all.map((file) => [file, 0]));
  const errors = [];
  for (const file of parts.flat()) {
    if (counts.has(file)) counts.set(file, counts.get(file) + 1);
    else errors.push(`server/test 에 없는 파일을 맡았다: ${file}`);
  }
  for (const [file, count] of counts) {
    if (count === 0) errors.push(`어느 러너도 맡지 않은 시험 파일: ${file}`);
    if (count > 1) errors.push(`러너가 겹쳐 맡은 시험 파일: ${file}`);
  }
  return errors;
}

// package.json의 dependencies 중 node_modules에 패키지 루트 package.json이 없는 것을 찾는다.
function missingDeps(serverDir) {
  const pkg = JSON.parse(readFileSync(join(serverDir, "package.json"), "utf8"));
  return Object.keys(pkg.dependencies ?? {}).filter(
    (name) => !existsSync(join(serverDir, "node_modules", name, "package.json")),
  );
}

function readIfExists(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

// run-all-tests 는 두 러너를 동시에 돌릴 수 있고 npm ci 는 node_modules 를 지우고 다시 깐다.
// 설치 여부 확인과 설치를 한 번에 하나만 하게 잠근다. 잠금은 작업 트리를 더럽히지 않게 임시 폴더에 둔다.
function withInstallLock(serverDir, deadline, action) {
  const id = createHash("sha256").update(realpathSync(serverDir)).digest("hex").slice(0, 16);
  const lock = join(tmpdir(), `oh-my-ai-server-install-${id}.lock`);
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const owner = readIfExists(lock);
    // 확인하는 사이에 정상 해제됐을 수 있으므로 다시 읽어 그대로일 때만 버려진 잠금으로 본다.
    if (owner && !isAlive(Number(owner)) && readIfExists(lock) === owner) {
      throw new Error(`끝난 프로세스(${owner})가 남긴 설치 잠금이 있다. 지우고 다시 실행한다: ${lock}`);
    }
    if (Date.now() >= deadline) throw new Error(`다른 러너의 의존성 설치를 기다리다 시간 초과: ${lock}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  try {
    return action();
  } finally {
    rmSync(lock, { force: true });
  }
}

function installDeps(repoRoot, serverDir, deadline) {
  const missing = missingDeps(serverDir);
  if (missing.length === 0) return;
  console.log(`server 의존성이 없다(${missing.join(", ")}). server/package-lock.json 기준으로 설치한다.`);
  const timeout = Math.min(INSTALL_TIMEOUT_MS, Math.max(1, deadline - Date.now()));
  const install = spawnSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["ci", "--prefix", "server", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: repoRoot, stdio: "inherit", env: process.env, timeout, killSignal: "SIGKILL" },
  );
  if (install.error?.code === "ETIMEDOUT") {
    throw new Error(`npm ci 가 ${Math.round(timeout / 1000)}초 안에 끝나지 않았다(시간 초과). 테스트를 건너뛰지 않는다.`);
  }
  if (install.error) throw new Error(`npm ci 실행 실패: ${install.error.message}`);
  if (install.signal) throw new Error(`npm ci 가 신호로 종료됨: ${install.signal}`);
  if (install.status !== 0) throw new Error(`npm ci 실패(exit ${install.status}). 테스트를 건너뛰지 않는다.`);
  const stillMissing = missingDeps(serverDir);
  if (stillMissing.length > 0) throw new Error(`npm ci 는 성공했지만 의존성이 아직 없다: ${stillMissing.join(", ")}`);
}

// 리포터 이벤트로 파일별 실행 수와 건너뜀을 판정한다.
// allowedSkips: [{ file, name, reason }], helperFiles: 시험 없이 import만 되는 파일 [{ file, reason }]. 둘 다 실제와 정확히 같아야 한다.
export function judgeEvents(files, events, { allowedSkips, helperFiles }) {
  const errors = [];
  const perFile = new Map();
  let total = null;
  for (const event of events) {
    if (event.type !== "test:summary") continue;
    if (event.file === undefined) total = event.counts;
    else perFile.set(event.file, event.counts);
  }

  const helpers = new Set(helperFiles.map(({ file }) => file));
  for (const file of helpers) {
    if (!files.includes(file)) errors.push(`${file}: 도우미 목록에 있지만 파일이 없다(목록 정리 필요)`);
    else if (perFile.has(file)) errors.push(`${file}: 도우미 목록에 있지만 시험이 있다(목록 정리 필요)`);
  }
  for (const file of files) {
    if (helpers.has(file)) continue;
    const counts = perFile.get(file);
    if (!counts) errors.push(`${file}: 파일별 요약이 없다(시험 0건이거나 도중에 끝났다)`);
    else if (counts.passed + counts.failed === 0) errors.push(`${file}: 실제로 실행된 시험이 0건이다`);
  }
  for (const file of perFile.keys()) {
    if (!files.includes(file)) errors.push(`${file}: 맡지 않은 파일이 실행됐다`);
  }
  if (!total) errors.push("node --test 전체 요약이 없다");
  else if (total.failed + total.cancelled > 0) errors.push(`실패 ${total.failed}건, 취소 ${total.cancelled}건`);

  const key = ({ file, name }) => `${file} :: ${name}`;
  const unused = allowedSkips.map(key);
  for (const event of events) {
    const isSkip = event.skip !== undefined && event.skip !== false;
    const isTodo = event.todo !== undefined && event.todo !== false;
    if (event.type === "test:summary" || (!isSkip && !isTodo)) continue;
    const at = isSkip ? unused.indexOf(key(event)) : -1;
    if (at >= 0) unused.splice(at, 1);
    else errors.push(`허용 목록에 없는 ${isSkip ? "건너뜀(skip)" : "todo"}: ${key(event)}`);
  }
  for (const item of unused) errors.push(`허용 목록에 있지만 건너뛰지 않은 시험(목록 정리 필요): ${item}`);
  return { errors, perFile, total };
}

function reportCounts(label, files, { perFile }, seconds) {
  // node의 전체 요약은 시험 없는 파일도 1건으로 세므로 파일별 요약을 더한다.
  const sum = (field) => [...perFile.values()].reduce((acc, counts) => acc + counts[field], 0);
  for (const file of files) {
    const c = perFile.get(file);
    console.log(`  - ${file}: ${c ? `실행 ${c.passed + c.failed}, 통과 ${c.passed}, 실패 ${c.failed}, 건너뜀 ${c.skipped}` : "시험 없음"}`);
  }
  const line = `${label}: 파일 ${perFile.size}/${files.length}개, 시험 ${sum("tests")}건`
    + ` (통과 ${sum("passed")}, 실패 ${sum("failed")}, 건너뜀 ${sum("skipped")}, todo ${sum("todo")}), ${seconds}초`;
  console.log(line);
  // run-all-tests 는 통과한 시험의 출력을 버리므로 실행 수 증거는 작업 요약에도 남긴다.
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
}

// 맡은 파일을 실행하고 오류 목록을 돌려준다. 빈 배열만 성공이다.
export function runServerTests({ label, repoRoot, files, allowedSkips = [], helperFiles = [], budgetMs = TOTAL_BUDGET_MS }) {
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs;
  const serverDir = join(repoRoot, "server");
  const testDir = join(serverDir, "test");
  if (files.length === 0) return [`${label}: 실행할 시험 파일이 없다`];

  const work = mkdtempSync(join(tmpdir(), "server-test-events-"));
  try {
    withInstallLock(serverDir, deadline, () => installDeps(repoRoot, serverDir, deadline));
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return [`의존성 준비에 전체 예산 ${budgetMs / 1000}초를 모두 썼다. 테스트를 실행하지 않는다.`];

    const eventsFile = join(work, "events.jsonl");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // 남아 있으면 node --test 가 시험을 돌리지 않고 성공으로 끝난다.
    const result = spawnSync(process.execPath, [
      "--test",
      "--test-reporter=spec", "--test-reporter-destination=stdout",
      `--test-reporter=${REPORTER}`, `--test-reporter-destination=${eventsFile}`,
      ...files.map((file) => join(testDir, file)),
    ], { cwd: serverDir, stdio: "inherit", env, timeout: remainingMs, killSignal: "SIGKILL" });

    if (result.error?.code === "ETIMEDOUT") {
      return [`node --test 가 남은 예산 ${Math.round(remainingMs / 1000)}초 안에 끝나지 않았다(시간 초과).`];
    }
    if (result.error) return [`node --test 실행 실패: ${result.error.message}`];
    if (result.signal) return [`node --test 가 신호로 종료됨: ${result.signal}`];

    const realTestDir = realpathSync(testDir);
    const toRelative = (file) => (existsSync(file) ? relative(realTestDir, realpathSync(file)).split(sep).join("/") : file);
    const events = readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).map((line) => {
      const event = JSON.parse(line);
      return event.file === undefined ? event : { ...event, file: toRelative(event.file) };
    });
    const judged = judgeEvents(files, events, { allowedSkips, helperFiles });
    reportCounts(label, files, judged, ((Date.now() - startedAt) / 1000).toFixed(1));
    const failed = events.filter((event) => event.type === "test:fail")
      .map((event) => `실패: ${event.file} :: ${event.name} — ${String(event.message).split("\n")[0]}`);
    if (result.status !== 0) judged.errors.push(`node --test 종료 코드 ${result.status}`);
    return [...failed, ...judged.errors];
  } catch (error) {
    return [error.message];
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function exitWith(errors) {
  for (const error of errors) console.error(`::error::${error}`);
  process.exit(errors.length === 0 ? 0 : 1);
}
