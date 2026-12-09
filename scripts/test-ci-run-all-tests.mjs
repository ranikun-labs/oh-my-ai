#!/usr/bin/env node
// RPL-200 fixture: 러너가 새 테스트 파일을 등록 없이 발견·실행하고, 제외/실패/타임아웃을 올바르게 처리하는지 검증한다.
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { coverageErrors } from './ci/run-all-tests.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const runner = resolve(here, 'ci', 'run-all-tests.mjs');
const root = mkdtempSync(join(tmpdir(), 'rpl200-runner-'));
const scriptsDir = join(root, 'scripts');
const markers = join(root, 'markers');
const exclusions = join(root, 'exclusions.txt');
mkdirSync(scriptsDir);
mkdirSync(markers);

// 테스트 파일은 실행 여부를 마커 파일로 남긴다.
const mjsTest = (name) => writeFileSync(
  join(scriptsDir, name),
  "import { writeFileSync } from 'node:fs';\nimport { join } from 'node:path';\n" +
  `writeFileSync(join(process.env.RUNNER_TEST_MARKER_DIR, '${name}'), 'ran');\n`,
);
const shTest = (name) => writeFileSync(join(scriptsDir, name), `touch "$RUNNER_TEST_MARKER_DIR/${name}"\n`);
// 기본 timeout 목록은 저장소 것을 쓰면 임시 디렉터리와 맞지 않으므로 빈 목록을 항상 넘긴다 (뒤의 extra가 덮어씀).
const emptyTimeouts = join(root, 'empty-timeouts.txt');
writeFileSync(emptyTimeouts, '# fixture\n');
// 직렬 전용 목록도 저장소 것을 쓰지 않도록 빈 목록을 기본으로 넘긴다 (뒤의 extra가 덮어씀).
const emptySerial = join(root, 'empty-serial.txt');
writeFileSync(emptySerial, '# fixture\n');
const runRunner = (extra = [], env = {}) => spawnSync(process.execPath, [runner, '--scripts-dir', scriptsDir, '--exclusions', exclusions, '--timeouts', emptyTimeouts, '--serial-file', emptySerial, '--tail-file', emptySerial, ...extra], {
  encoding: 'utf8',
  env: { ...process.env, RUNNER_TEST_MARKER_DIR: markers, RUN_ALL_TESTS_JOBS: '', ...env },
});
const ran = () => readdirSync(markers).sort();

try {
  // 1) 등록 없이 두 종류 확장자 발견 + 제외 목록 반영 + 헬퍼(비-test 파일) 무시.
  mjsTest('test-alpha.mjs');
  shTest('test-beta.sh');
  mjsTest('test-skipped.mjs');
  writeFileSync(join(scriptsDir, 'helper-not-a-test.mjs'), "throw new Error('helper must not run');\n");
  writeFileSync(exclusions, '# fixture\ntest-skipped.mjs  # 픽스처: 네트워크 필요 가정\n');
  let res = runRunner();
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(ran(), ['test-alpha.mjs', 'test-beta.sh'], 'auto-discovered set must exclude helper and excluded test');
  assert.match(res.stdout, /\[EXCLUDED\] test-skipped\.mjs/);

  // 2) 등록 변경 없이 새 파일만 추가해도 다음 실행에서 자동 발견된다.
  rmSync(markers, { recursive: true, force: true });
  mkdirSync(markers);
  mjsTest('test-added-later.mjs');
  res = runRunner();
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(ran(), ['test-added-later.mjs', 'test-alpha.mjs', 'test-beta.sh']);

  // 3) 실패하는 테스트가 있으면 non-zero 종료.
  writeFileSync(join(scriptsDir, 'test-broken.mjs'), 'process.exit(3);\n');
  res = runRunner();
  assert.notEqual(res.status, 0);
  assert.match(res.stdout, /failed:\s+1/);

  // 4) 타임아웃은 실패로 집계된다.
  rmSync(join(scriptsDir, 'test-broken.mjs'));
  writeFileSync(join(scriptsDir, 'test-hang.mjs'), 'setTimeout(() => {}, 60000);\n');
  res = runRunner(['--timeout', '1']);
  assert.notEqual(res.status, 0);
  assert.match(res.stdout, /\[TIMEOUT\] test-hang\.mjs/);

  // 4-1) 파일별 timeout 상향 목록이 전역 --timeout보다 우선한다.
  rmSync(join(scriptsDir, 'test-hang.mjs'));
  writeFileSync(join(scriptsDir, 'test-slow.mjs'), 'setTimeout(() => {}, 1500);\n');
  const timeoutsFile = join(root, 'timeouts.txt');
  writeFileSync(timeoutsFile, '# fixture\ntest-slow.mjs  10  # 픽스처: 느린 테스트 가정\n');
  writeFileSync(exclusions, '# fixture\n');
  res = runRunner(['--timeout', '1', '--timeouts', timeoutsFile]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /\[PASS\] test-slow\.mjs/);

  // 5) 사유 없는 제외 항목은 거부한다.
  writeFileSync(exclusions, 'test-alpha.mjs\n');
  res = runRunner();
  assert.equal(res.status, 2);
  assert.match(res.stderr, /사유 필수/);

  // 6) 누락·중복 검출: 실행 대상과 시작/완료 목록이 정확히 일치해야 통과한다.
  assert.deepEqual(coverageErrors(['a', 'b'], ['a', 'b'], ['b', 'a']), []);
  assert.ok(coverageErrors(['a', 'b'], ['a'], ['a']).some((e) => /count for b is 0/.test(e)), 'missing test must be reported');
  assert.ok(coverageErrors(['a'], ['a', 'a'], ['a']).length > 0, 'duplicate start must be reported');
  assert.ok(coverageErrors(['a'], ['a', 'x'], ['a', 'x']).some((e) => /unexpected test: x/.test(e)), 'unexpected test must be reported');

  // 7) 병렬 실행: 직렬 레인과 풀은 동시에 돌고, 레인끼리는 겹치지 않으며, 전체 동시 실행 수는 jobs를 넘지 않는다.
  //    tail 목록은 레인과 풀이 모두 끝난 뒤에 돈다.
  const pdir = join(root, 'parallel');
  const plog = join(root, 'parallel.log');
  const pmarks = join(root, 'parallel-marks');
  const pserial = join(root, 'parallel-serial.txt');
  const ptail = join(root, 'parallel-tail.txt');
  mkdirSync(pdir);
  mkdirSync(pmarks);
  // 시작/종료를 로그에 남기고 1500ms 머문다. 표식 파일로 "레인과 풀이 동시에 떠 있었음"을 결정적으로 확인한다.
  // RUNNER_TEST_RENDEZVOUS=1 이면 레인 테스트는 풀 테스트의 시작 표식을, 풀 테스트는 레인 테스트의 시작 표식을 기다린다(최대 30초).
  // 시작 표식은 기다리기 전에 쓰므로, 두 쪽이 모두 살아 있어야 통과한다. 시간 제한 단언에 기대지 않는다.
  const timedTest = (name, lane) => writeFileSync(join(pdir, name),
    "import { appendFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';\n" +
    "import { join } from 'node:path';\n" +
    "const log = process.env.RUNNER_TEST_LOG;\n" +
    "const marks = process.env.RUNNER_TEST_MARKS;\n" +
    `const id = '${name}';\n` +
    `const isLane = ${lane};\n` +
    "appendFileSync(log, 'start ' + id + '\\n');\n" +
    "writeFileSync(join(marks, (isLane ? 'lane-' : 'pool-') + id), 'x');\n" +
    "const waitFor = (pred) => { const end = Date.now() + 30000; while (!pred()) { if (Date.now() > end) { console.error('rendezvous timeout ' + id); process.exit(1); } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); } };\n" +
    "if (process.env.RUNNER_TEST_RENDEZVOUS === '1') {\n" +
    "  if (isLane) waitFor(() => readdirSync(marks).some((f) => f.startsWith('pool-')));\n" +
    "  else waitFor(() => existsSync(join(marks, 'lane-test-a-serial.mjs')));\n" +
    "}\n" +
    "setTimeout(() => appendFileSync(log, 'end ' + id + '\\n'), 1500);\n");
  const LANE = ['test-a-serial.mjs', 'test-b-serial.mjs'];
  const POOL = ['test-p1.mjs', 'test-p2.mjs', 'test-p3.mjs', 'test-p4.mjs'];
  const TAIL = 'test-t-tail.mjs';
  for (const name of LANE) timedTest(name, true);
  for (const name of POOL) timedTest(name, false);
  timedTest(TAIL, false);
  writeFileSync(pserial, '# fixture\ntest-a-serial.mjs  # 픽스처: 공유 자원을 쓰는 것으로 가정\ntest-b-serial.mjs  # 픽스처: 공유 자원을 쓰는 것으로 가정\n');
  writeFileSync(ptail, '# fixture\ntest-t-tail.mjs  # 픽스처: 벽시계 단언으로 가정\n');
  const runPar = (extra = [], env = {}) => {
    rmSync(plog, { force: true });
    rmSync(pmarks, { recursive: true, force: true });
    mkdirSync(pmarks);
    return spawnSync(process.execPath, [runner, '--scripts-dir', pdir, '--exclusions', emptySerial, '--timeouts', emptyTimeouts, '--serial-file', pserial, '--tail-file', ptail, ...extra], {
      encoding: 'utf8',
      env: { ...process.env, RUNNER_TEST_LOG: plog, RUNNER_TEST_MARKS: pmarks, RUN_ALL_TESTS_JOBS: '', RUNNER_TEST_RENDEZVOUS: '', ...env },
    });
  };
  const logLines = () => readFileSync(plog, 'utf8').trim().split('\n');
  const maxActive = (lines) => {
    let active = 0;
    let max = 0;
    for (const line of lines) {
      active += line.startsWith('start ') ? 1 : -1;
      max = Math.max(max, active);
    }
    return max;
  };
  const onlyTests = (lines, names) => lines.filter((l) => names.some((n) => l.endsWith(n)));
  const startOrder = (lines) => lines.filter((l) => l.startsWith('start ')).map((l) => l.slice('start '.length));

  let pr = runPar(['--jobs', '2'], { RUNNER_TEST_RENDEZVOUS: '1' });
  assert.equal(pr.status, 0, pr.stdout + pr.stderr);
  let lines = logLines();
  assert.equal(lines.length, 14, 'every test must start and end exactly once');
  // 동시 실행 수는 jobs(2)를 넘지 않는다. 로그 구간은 슬롯 구간 안에 있으므로 이 검사는 결정적이다.
  assert.ok(maxActive(lines) <= 2, 'total concurrency (lane + pool) must not exceed --jobs');
  // 레인 테스트끼리는 겹치지 않는다.
  assert.equal(maxActive(onlyTests(lines, LANE)), 1, 'serial-lane tests must never overlap each other');
  // 레인과 풀은 실제로 동시에 떴다(표식 기반 rendezvous가 성공해야 exit 0이다). 풀 테스트 한 개와 레인이 겹친다.
  assert.equal(lines.filter((l) => l.startsWith('start ')).length, 7);
  // tail 목록은 레인·풀이 모두 끝난 뒤에 시작한다.
  const lastOtherEnd = Math.max(...lines.map((l, i) => (l.startsWith('end ') && !l.endsWith(TAIL) ? i : -1)));
  assert.ok(lines.indexOf(`start ${TAIL}`) > lastOtherEnd, 'tail test must start after the lane and pool finish');
  assert.match(pr.stdout, /concurrency 2 \(serial-lane 2, pool 1, tail 1\)/);
  assert.match(pr.stdout, /coverage:\s+ok/);

  // 7-1) 동시 실행 수 1(환경변수)이면 발견 순서대로 한 개씩 돈다. 레인·tail 분할은 하지 않는다.
  pr = runPar([], { RUN_ALL_TESTS_JOBS: '1' });
  assert.equal(pr.status, 0, pr.stdout + pr.stderr);
  lines = logLines();
  assert.equal(maxActive(lines), 1);
  assert.deepEqual(startOrder(lines), [...LANE, ...POOL, TAIL].sort());

  // 7-2) 잘못된 동시 실행 수는 거부한다.
  for (const bad of ['0', 'abc', '17']) {
    pr = runPar([], { RUN_ALL_TESTS_JOBS: bad });
    assert.notEqual(pr.status, 0, `RUN_ALL_TESTS_JOBS=${bad} must be rejected`);
    assert.match(pr.stderr, /RUN_ALL_TESTS_JOBS must be an integer from 1 to 16/);
  }

  // 8) 실패 출력 격리: 실패한 테스트의 출력은 자기 블록에만 나오고 통과한 테스트 출력과 섞이지 않는다.
  const fdir = join(root, 'failing');
  mkdirSync(fdir);
  writeFileSync(join(fdir, 'test-ok-one.mjs'), "console.log('OK-ONE-LINE');\n");
  writeFileSync(join(fdir, 'test-bad-two.mjs'), "console.log('BAD-TWO-OUT');\nconsole.error('BAD-TWO-ERR');\nprocess.exit(3);\n");
  const fr = spawnSync(process.execPath, [runner, '--scripts-dir', fdir, '--exclusions', emptySerial, '--timeouts', emptyTimeouts, '--serial-file', emptySerial, '--tail-file', emptySerial, '--jobs', '2'], { encoding: 'utf8' });
  assert.equal(fr.status, 1, fr.stdout + fr.stderr);
  assert.match(fr.stdout, /\[PASS\] test-ok-one\.mjs/);
  assert.match(fr.stdout, /\[FAIL\] test-bad-two\.mjs/);
  assert.match(fr.stdout, /failed:\s+1/);
  const failBlock = fr.stdout.split('----- output tail: test-bad-two.mjs -----')[1].split('\n-----')[0];
  assert.match(failBlock, /BAD-TWO-OUT/);
  assert.match(failBlock, /BAD-TWO-ERR/);
  assert.doesNotMatch(failBlock, /OK-ONE-LINE/);

  // 8-1) 심링크로 실행해도 실행기가 돌고, 실패한 테스트가 실패로 집계된다(조용히 0개 실행으로 끝나면 안 된다).
  const linkDir = join(root, 'linked');
  mkdirSync(linkDir);
  const linkPath = join(linkDir, 'run-link.mjs');
  symlinkSync(runner, linkPath);
  const lr = spawnSync(process.execPath, [linkPath, '--scripts-dir', fdir, '--exclusions', emptySerial, '--timeouts', emptyTimeouts, '--serial-file', emptySerial, '--tail-file', emptySerial, '--jobs', '2'], { encoding: 'utf8' });
  assert.equal(lr.status, 1, `symlinked runner must still run and fail: ${lr.stdout}${lr.stderr}`);
  assert.match(lr.stdout, /\[FAIL\] test-bad-two\.mjs/);

  // 8-2) 기본 직렬 목록 파일이 없으면 오류로 끝난다(기본 경로를 조용히 빈 목록으로 보지 않는다).
  const copyDir = join(root, 'copy', 'ci');
  mkdirSync(copyDir, { recursive: true });
  copyFileSync(runner, join(copyDir, 'run-all-tests.mjs'));
  const mr = spawnSync(process.execPath, [join(copyDir, 'run-all-tests.mjs'), '--scripts-dir', fdir, '--exclusions', emptySerial, '--timeouts', emptyTimeouts], { encoding: 'utf8' });
  assert.equal(mr.status, 2, mr.stdout + mr.stderr);
  assert.match(mr.stderr, /기본 직렬 전용 목록이 없다/);
  // 다른 경로를 명시하면 기존처럼 빈 목록으로 본다.
  const explicit = spawnSync(process.execPath, [join(copyDir, 'run-all-tests.mjs'), '--scripts-dir', fdir, '--exclusions', emptySerial, '--timeouts', emptyTimeouts, '--serial-file', join(root, 'absent-serial.txt'), '--tail-file', emptySerial, '--jobs', '1'], { encoding: 'utf8' });
  assert.equal(explicit.status, 1, 'explicit missing serial path keeps the old empty-list behavior');

  // 9) 직렬·tail 목록 검증: 사유 없음 / 존재하지 않는 테스트 / 두 목록 중복은 설정 오류(2)로 거부한다.
  writeFileSync(pserial, 'test-a-serial.mjs\n');
  pr = runPar();
  assert.equal(pr.status, 2);
  assert.match(pr.stderr, /serial line 1: .*사유 필수/);
  writeFileSync(pserial, '# fixture\ntest-missing.mjs  # 픽스처\n');
  pr = runPar();
  assert.equal(pr.status, 2);
  assert.match(pr.stderr, /serial 목록이 존재하지 않는 테스트를 가리킴/);
  writeFileSync(pserial, '# fixture\ntest-a-serial.mjs  # 픽스처\n');
  writeFileSync(ptail, '# fixture\ntest-a-serial.mjs  # 픽스처\n');
  pr = runPar();
  assert.equal(pr.status, 2);
  assert.match(pr.stderr, /직렬 전용과 tail 목록에 모두 있음/);

  console.log('ok: runner discovers new test files without registration, honors exclusions, and fails on failure/timeout');
  console.log('ok: runner detects coverage mismatch, runs serial lane alongside pool within jobs, keeps tail last, and isolates failure output');
  console.log('ok: runner works through a symlink and rejects a missing default serial list');
} finally {
  rmSync(root, { recursive: true, force: true });
}
