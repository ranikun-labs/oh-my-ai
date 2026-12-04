#!/usr/bin/env node
// RPL-200: 모든 PR/master push에서 standalone 테스트를 자동 발견해 실행한다.
// 새 테스트 파일은 워크플로나 목록에 등록하지 않아도 scripts/test-*.{mjs,cjs,sh} 패턴이면 실행된다.
// 제외는 scripts/ci/test-exclusions.txt 에만 적는다 (네트워크 또는 개인 정책 파일 필요 테스트만, 사유 필수).
//
// 파일별 timeout 상향은 scripts/ci/test-timeouts.txt 에 사유와 함께 적는다.
// 사용법: node scripts/ci/run-all-tests.mjs [--scripts-dir DIR] [--exclusions FILE] [--timeouts FILE] [--timeout SEC]
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const TEST_NAME = /^test-.+\.(mjs|cjs|sh)$/;
const TAIL_LINES = 60;

function parseArgs(argv) {
  const opts = {
    scriptsDir: join(repoRoot, 'scripts'),
    exclusions: join(here, 'test-exclusions.txt'),
    timeouts: join(here, 'test-timeouts.txt'),
    timeoutSec: 300,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--scripts-dir') { opts.scriptsDir = resolve(value); i += 1; }
    else if (flag === '--exclusions') { opts.exclusions = resolve(value); i += 1; }
    else if (flag === '--timeouts') { opts.timeouts = resolve(value); i += 1; }
    else if (flag === '--timeout') { opts.timeoutSec = Number(value); i += 1; }
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (!Number.isFinite(opts.timeoutSec) || opts.timeoutSec <= 0) throw new Error('--timeout must be a positive number');
  return opts;
}

// 형식: `test-name.mjs  # 사유` — 사유 없는 제외는 거부한다.
function readExclusions(file) {
  const excluded = new Map();
  const errors = [];
  if (!existsSync(file)) return { excluded, errors };
  readFileSync(file, 'utf8').split('\n').forEach((raw, idx) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const match = line.match(/^(\S+)\s+#\s*(\S.*)$/);
    if (!match) {
      errors.push(`exclusions line ${idx + 1}: "<test-file> # <reason>" 형식이어야 한다 (사유 필수): ${line}`);
      return;
    }
    excluded.set(match[1], match[2]);
  });
  return { excluded, errors };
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

function runOne(name, scriptsDir, timeoutMs) {
  const file = join(scriptsDir, name);
  const command = name.endsWith('.sh') ? 'bash' : 'node';
  const started = Date.now();
  const result = spawnSync(command, [file], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: 256 * 1024 * 1024,
    env: process.env,
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  let status = 'pass';
  if (result.error?.code === 'ETIMEDOUT') status = 'timeout';
  else if (result.error || result.status !== 0) status = 'fail';
  return { name, status, seconds, output: `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? `\n[runner] ${result.error.message}` : ''}` };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { excluded, errors } = readExclusions(opts.exclusions);
  const { overrides, errors: timeoutErrors } = readTimeouts(opts.timeouts);
  errors.push(...timeoutErrors);
  const discovered = discover(opts.scriptsDir);
  for (const name of excluded.keys()) {
    if (!discovered.includes(name)) errors.push(`exclusion이 존재하지 않는 테스트를 가리킴 (정리 필요): ${name}`);
  }
  for (const name of overrides.keys()) {
    if (!discovered.includes(name)) errors.push(`timeout 항목이 존재하지 않는 테스트를 가리킴 (정리 필요): ${name}`);
  }
  if (discovered.length === 0) errors.push(`no test files matched in ${opts.scriptsDir}`);
  if (errors.length > 0) {
    console.error(errors.map((e) => `::error::${e}`).join('\n'));
    process.exit(2);
  }

  const toRun = discovered.filter((name) => !excluded.has(name));
  console.log(`discovered ${discovered.length} test file(s) in ${opts.scriptsDir}`);
  for (const name of discovered.filter((n) => excluded.has(n))) {
    console.log(`[EXCLUDED] ${name} — ${excluded.get(name)}`);
  }

  const results = [];
  for (const name of toRun) {
    const timeoutSec = overrides.get(name) ?? opts.timeoutSec;
    const result = runOne(name, opts.scriptsDir, timeoutSec * 1000);
    results.push(result);
    const label = result.status === 'pass' ? 'PASS' : result.status.toUpperCase();
    console.log(`[${label}] ${name} (${result.seconds}s)`);
    if (result.status !== 'pass') {
      const tail = result.output.trimEnd().split('\n').slice(-TAIL_LINES).join('\n');
      console.log(`----- output tail: ${name} -----\n${tail}\n-----`);
      console.log(`::error title=${name}::${result.status}`);
    }
  }

  const passed = results.filter((r) => r.status === 'pass');
  const failed = results.filter((r) => r.status !== 'pass');
  const timeouts = results.filter((r) => r.status === 'timeout').length;
  const summary = [
    '== all-tests summary ==',
    `discovered: ${discovered.length}`,
    `excluded:   ${discovered.length - toRun.length}`,
    `run:        ${results.length}`,
    `passed:     ${passed.length}`,
    `failed:     ${failed.length} (timeout ${timeouts})`,
  ];
  if (failed.length > 0) summary.push(`failed tests: ${failed.map((r) => r.name).join(', ')}`);
  console.log(summary.join('\n'));

  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = results.map((r) => `| ${r.name} | ${r.status} | ${r.seconds}s |`).join('\n');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## all-tests\n\n${summary.map((l) => `- ${l}`).join('\n')}\n\n| test | status | time |\n|---|---|---|\n${rows}\n`);
  }
  process.exit(failed.length > 0 ? 1 : 0);
}

main();
