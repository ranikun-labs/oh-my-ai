#!/usr/bin/env node
// RPL-200 fixture: 러너가 새 테스트 파일을 등록 없이 발견·실행하고, 제외/실패/타임아웃을 올바르게 처리하는지 검증한다.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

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
const runRunner = (extra = []) => spawnSync(process.execPath, [runner, '--scripts-dir', scriptsDir, '--exclusions', exclusions, '--timeouts', emptyTimeouts, ...extra], {
  encoding: 'utf8',
  env: { ...process.env, RUNNER_TEST_MARKER_DIR: markers },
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

  console.log('ok: runner discovers new test files without registration, honors exclusions, and fails on failure/timeout');
} finally {
  rmSync(root, { recursive: true, force: true });
}
