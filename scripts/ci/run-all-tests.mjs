#!/usr/bin/env node
// RPL-200: 모든 PR/master push에서 standalone 테스트를 자동 발견해 실행한다.
// 새 테스트 파일은 워크플로나 목록에 등록하지 않아도 scripts/test-*.{mjs,cjs,sh} 패턴이면 실행된다.
// 제외는 scripts/ci/test-exclusions.txt 에만 적는다 (네트워크 또는 개인 정책 파일 필요 테스트만, 사유 필수).
//
// 파일별 timeout 상향은 scripts/ci/test-timeouts.txt 에 사유와 함께 적는다.
//
// RPL-472: 테스트를 제한된 병렬(기본 4, RUN_ALL_TESTS_JOBS 또는 --jobs로 1~16)로 돌려 대기 시간을 줄인다.
// - 판정(발견 규칙·제외·timeout·실패 집계)은 직렬 실행과 같다. 병렬은 실행 순서와 시간만 바꾼다.
// - 저장소 원본 작업 트리를 쓰거나 원본 상태를 비교하는 테스트는 scripts/ci/test-serial.txt(직렬 레인)에 적는다.
//   레인은 한 번에 하나만 돌아 레인끼리는 겹치지 않는다. 풀과는 동시에 돈다.
// - 벽시계 시간 단언처럼 CPU 경쟁에 민감한 테스트는 scripts/ci/test-tail.txt 에 적는다. 모두 끝난 뒤 단독으로 돈다.
// - 동시 실행 수가 1이면 전체를 발견 순서대로 직렬 실행한다(기존 동작과 같다).
// - 끝에서 발견 수 = 실행 수 = 결과 수를 확인하고 어긋나면 실패로 종료한다.
//
// 사용법: node scripts/ci/run-all-tests.mjs [--scripts-dir DIR] [--exclusions FILE] [--timeouts FILE]
//                                          [--serial-file FILE] [--tail-file FILE] [--timeout SEC] [--jobs N]
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const TEST_NAME = /^test-.+\.(mjs|cjs|sh)$/;
const TAIL_LINES = 60;
const DEFAULT_JOBS = 4;
const MAX_JOBS = 16;
// 시간 초과로 죽인 뒤 파이프를 잡고 있는 손자 프로세스 때문에 멈추지 않도록 마감하는 유예 시간.
const KILL_GRACE_MS = 5000;

function parseJobs(raw, label) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_JOBS) throw new Error(`${label} must be an integer from 1 to ${MAX_JOBS}: ${raw}`);
  return n;
}

function parseArgs(argv) {
  const envJobs = process.env.RUN_ALL_TESTS_JOBS;
  const opts = {
    scriptsDir: join(repoRoot, 'scripts'),
    exclusions: join(here, 'test-exclusions.txt'),
    timeouts: join(here, 'test-timeouts.txt'),
    serialFile: join(here, 'test-serial.txt'),
    serialExplicit: false,
    tailFile: join(here, 'test-tail.txt'),
    timeoutSec: 300,
    jobs: envJobs === undefined || envJobs === '' ? DEFAULT_JOBS : parseJobs(envJobs, 'RUN_ALL_TESTS_JOBS'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--scripts-dir') { opts.scriptsDir = resolve(value); i += 1; }
    else if (flag === '--exclusions') { opts.exclusions = resolve(value); i += 1; }
    else if (flag === '--timeouts') { opts.timeouts = resolve(value); i += 1; }
    else if (flag === '--serial-file') { opts.serialFile = resolve(value); opts.serialExplicit = true; i += 1; }
    else if (flag === '--tail-file') { opts.tailFile = resolve(value); i += 1; }
    else if (flag === '--timeout') { opts.timeoutSec = Number(value); i += 1; }
    else if (flag === '--jobs') { opts.jobs = parseJobs(value, '--jobs'); i += 1; }
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (!Number.isFinite(opts.timeoutSec) || opts.timeoutSec <= 0) throw new Error('--timeout must be a positive number');
  return opts;
}

// 형식: `test-name.mjs  # 사유` — 사유 없는 항목은 거부한다. 제외 목록과 직렬 전용 목록이 같은 형식을 쓴다.
function readReasonList(file, label) {
  const items = new Map();
  const errors = [];
  if (!existsSync(file)) return { items, errors };
  readFileSync(file, 'utf8').split('\n').forEach((raw, idx) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const match = line.match(/^(\S+)\s+#\s*(\S.*)$/);
    if (!match) {
      errors.push(`${label} line ${idx + 1}: "<test-file> # <reason>" 형식이어야 한다 (사유 필수): ${line}`);
      return;
    }
    items.set(match[1], match[2]);
  });
  return { items, errors };
}

// 기본 timeout(--timeout)을 파일별로 올리는 목록. 형식: `test-name  <seconds>  # 사유`
function readTimeouts(file) {
  const overrides = new Map();
  const errors = [];
  if (!existsSync(file)) return { overrides, errors };
  readFileSync(file, 'utf8').split('\n').forEach((raw, idx) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const match = line.match(/^(\S+)\s+(\d+)\s+#\s*(\S.*)$/);
    if (!match || Number(match[2]) <= 0) {
      errors.push(`timeouts line ${idx + 1}: "<test-file> <seconds> # <reason>" 형식이어야 한다 (사유 필수): ${line}`);
      return;
    }
    overrides.set(match[1], Number(match[2]));
  });
  return { overrides, errors };
}

function discover(scriptsDir) {
  return readdirSync(scriptsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && TEST_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

// 테스트 한 개를 자식 프로세스로 실행한다. stdin은 닫힌 상태(기존 spawnSync의 빈 입력과 같다),
// stdout/stderr는 테스트별로 모아 두었다가 완료 후 한 덩어리로 출력한다.
function runOne(name, scriptsDir, timeoutMs) {
  const file = join(scriptsDir, name);
  const command = name.endsWith('.sh') ? 'bash' : 'node';
  const started = Date.now();
  return new Promise((done) => {
    const out = [];
    const err = [];
    let timedOut = false;
    let spawnError = null;
    let settled = false;
    let timer = null;
    let fallback = null;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(fallback);
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      let status = 'pass';
      if (timedOut) status = 'timeout';
      else if (spawnError || code !== 0) status = 'fail';
      let output = `${Buffer.concat(out).toString('utf8')}${Buffer.concat(err).toString('utf8')}`;
      if (spawnError) output += `\n[runner] ${spawnError.message}`;
      done({ name, status, seconds, output });
    };
    const child = spawn(command, [file], {
      cwd: repoRoot,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      fallback = setTimeout(() => finish(null), KILL_GRACE_MS);
    }, timeoutMs);
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => { spawnError = error; finish(null); });
    child.on('close', (code) => finish(code));
  });
}

function report(result) {
  const label = result.status === 'pass' ? 'PASS' : result.status.toUpperCase();
  const lines = [`[${label}] ${result.name} (${result.seconds}s)`];
  if (result.status !== 'pass') {
    const tail = result.output.trimEnd().split('\n').slice(-TAIL_LINES).join('\n');
    lines.push(`----- output tail: ${result.name} -----`, tail, '-----', `::error title=${result.name}::${result.status}`);
  }
  console.log(lines.join('\n'));
}

// names를 최대 jobs개씩 동시에 실행한다. 각 테스트는 정확히 한 번 exec된다.
async function runPool(names, jobs, exec) {
  let next = 0;
  const worker = async () => {
    while (next < names.length) {
      const name = names[next];
      next += 1;
      report(await exec(name));
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, names.length) }, worker));
}

// 실행 대상(expected)과 실제 시작(started)·완료(finished) 목록이 정확히 일치하는지 본다.
// 빠진 테스트, 두 번 실행된 테스트, 대상 밖 테스트가 있으면 오류 목록을 돌려준다.
export function coverageErrors(expected, started, finished) {
  const errors = [];
  const expectedSet = new Set(expected);
  for (const [label, list] of [['started', started], ['finished', finished]]) {
    if (list.length !== expected.length) errors.push(`${label} ${list.length} != expected ${expected.length}`);
    const counts = new Map();
    for (const name of list) counts.set(name, (counts.get(name) ?? 0) + 1);
    for (const name of expected) {
      const count = counts.get(name) ?? 0;
      if (count !== 1) errors.push(`${label} count for ${name} is ${count} (expected 1)`);
    }
    for (const name of counts.keys()) {
      if (!expectedSet.has(name)) errors.push(`${label} unexpected test: ${name}`);
    }
  }
  return errors;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { items: excluded, errors } = readReasonList(opts.exclusions, 'exclusions');
  const { overrides, errors: timeoutErrors } = readTimeouts(opts.timeouts);
  const serialRead = readReasonList(opts.serialFile, 'serial');
  const tailRead = readReasonList(opts.tailFile, 'tail');
  const serial = serialRead.items;
  const tail = tailRead.items;
  errors.push(...timeoutErrors, ...serialRead.errors, ...tailRead.errors);
  // 기본 직렬 목록이 없으면 조용히 빈 목록으로 돌지 않고 실패한다. 다른 경로를 명시한 경우는 기존처럼 빈 목록으로 본다.
  if (!opts.serialExplicit && !existsSync(opts.serialFile)) {
    errors.push(`기본 직렬 전용 목록이 없다 (복구 필요): ${opts.serialFile}`);
  }
  const discovered = discover(opts.scriptsDir);
  for (const name of excluded.keys()) {
    if (!discovered.includes(name)) errors.push(`exclusion이 존재하지 않는 테스트를 가리킴 (정리 필요): ${name}`);
  }
  for (const name of overrides.keys()) {
    if (!discovered.includes(name)) errors.push(`timeout 항목이 존재하지 않는 테스트를 가리킴 (정리 필요): ${name}`);
  }
  for (const name of serial.keys()) {
    if (!discovered.includes(name)) errors.push(`serial 목록이 존재하지 않는 테스트를 가리킴 (정리 필요): ${name}`);
    else if (excluded.has(name)) errors.push(`serial 목록이 제외된 테스트를 가리킴 (정리 필요): ${name}`);
  }
  for (const name of tail.keys()) {
    if (!discovered.includes(name)) errors.push(`tail 목록이 존재하지 않는 테스트를 가리킴 (정리 필요): ${name}`);
    else if (excluded.has(name)) errors.push(`tail 목록이 제외된 테스트를 가리킴 (정리 필요): ${name}`);
    else if (serial.has(name)) errors.push(`같은 테스트가 직렬 전용과 tail 목록에 모두 있음: ${name}`);
  }
  if (discovered.length === 0) errors.push(`no test files matched in ${opts.scriptsDir}`);
  if (errors.length > 0) {
    console.error(errors.map((e) => `::error::${e}`).join('\n'));
    process.exit(2);
  }

  const toRun = discovered.filter((name) => !excluded.has(name));
  // 동시 실행 수 jobs는 직렬 레인을 포함한 전체 상한이다.
  //  - jobs=1: 분할 없이 발견 순서대로 한 개씩 돈다.
  //  - jobs>=2: 직렬 레인(serial 목록, 한 번에 하나) 1개가 병렬 풀(jobs-1개)과 동시에 돈다.
  //    레인이 비어 있으면 풀이 jobs개를 쓴다. 레인과 풀은 서로 격리되지 않는다. 레인은 "레인끼리 겹치지 않음"만 보장한다.
  //  - tail 목록은 레인·풀이 모두 끝난 뒤 한 번에 하나씩 돈다. 벽시계 시간 단언처럼 CPU 경쟁에 민감한 테스트용이다.
  const serialLane = opts.jobs === 1 ? [] : toRun.filter((name) => serial.has(name));
  const tailNames = opts.jobs === 1 ? [] : toRun.filter((name) => tail.has(name));
  const poolNames = opts.jobs === 1 ? toRun : toRun.filter((name) => !serial.has(name) && !tail.has(name));
  const poolWorkers = serialLane.length > 0 ? opts.jobs - 1 : opts.jobs;
  console.log(`discovered ${discovered.length} test file(s) in ${opts.scriptsDir}`);
  console.log(`concurrency ${opts.jobs} (serial-lane ${serialLane.length}, pool ${poolWorkers}, tail ${tailNames.length})`);
  for (const name of discovered.filter((n) => excluded.has(n))) {
    console.log(`[EXCLUDED] ${name} — ${excluded.get(name)}`);
  }

  const startedNames = [];
  const results = [];
  const exec = async (name) => {
    startedNames.push(name);
    const timeoutSec = overrides.get(name) ?? opts.timeoutSec;
    const result = await runOne(name, opts.scriptsDir, timeoutSec * 1000);
    results.push(result);
    return result;
  };

  const wallStarted = Date.now();
  await Promise.all([runPool(poolNames, poolWorkers, exec), runPool(serialLane, 1, exec)]);
  await runPool(tailNames, 1, exec);
  const wallSeconds = ((Date.now() - wallStarted) / 1000).toFixed(1);

  const coverage = coverageErrors(toRun, startedNames, results.map((r) => r.name));
  const passed = results.filter((r) => r.status === 'pass');
  const failed = results.filter((r) => r.status !== 'pass');
  const timeouts = results.filter((r) => r.status === 'timeout').length;
  const testSeconds = results.reduce((sum, r) => sum + Number(r.seconds), 0).toFixed(1);
  const summary = [
    '== all-tests summary ==',
    `discovered: ${discovered.length}`,
    `excluded:   ${discovered.length - toRun.length}`,
    `run:        ${results.length}`,
    `passed:     ${passed.length}`,
    `failed:     ${failed.length} (timeout ${timeouts})`,
    `concurrency: ${opts.jobs} (serial-lane ${serialLane.length}, pool ${poolWorkers}, tail ${tailNames.length})`,
    `wall-clock: ${wallSeconds}s (sum of test times ${testSeconds}s)`,
    `coverage:   ${coverage.length === 0 ? 'ok' : 'MISMATCH'}`,
  ];
  if (failed.length > 0) summary.push(`failed tests: ${failed.map((r) => r.name).join(', ')}`);
  if (coverage.length > 0) {
    summary.push(...coverage.map((e) => `coverage error: ${e}`));
    console.log(coverage.map((e) => `::error::coverage ${e}`).join('\n'));
  }
  console.log(summary.join('\n'));

  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = results.map((r) => `| ${r.name} | ${r.status} | ${r.seconds}s |`).join('\n');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## all-tests\n\n${summary.map((l) => `- ${l}`).join('\n')}\n\n| test | status | time |\n|---|---|---|\n${rows}\n`);
  }
  process.exit(failed.length > 0 || coverage.length > 0 ? 1 : 0);
}

// 다른 스크립트가 coverageErrors를 import할 때는 실행하지 않는다.
// 심링크로 실행해도 같은 파일이면 실행한다(양쪽 모두 실제 경로로 비교한다).
const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isDirectRun) {
  main().catch((error) => {
    console.error(error.stack ?? error);
    process.exit(1);
  });
}
