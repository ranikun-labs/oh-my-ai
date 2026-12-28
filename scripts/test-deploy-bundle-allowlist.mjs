#!/usr/bin/env node
// RPL-357: 배포 묶음 목록 검사를 CI(baseline-all-tests, scripts/test-*.mjs 자동 발견)에서 실행한다.
// 검사 로직은 복제하지 않는다. server/test/deploy-package.test.mjs 의 "배포 묶음 목록" 시험만 자식 프로세스로 돌린다.
// server/node_modules 가 없는 CI 에서도 돈다: 그 시험 묶음은 의존성 없이 파일만 읽는다(임시 스테이지 시험은 이름 필터로 뺀다).
// 실패 조건: 자식 시험이 실패하거나, 필터에 걸린 시험 수가 기대치(4개)와 다르면 실패한다(이름이 바뀌어 0개가 도는 것을 막는다).
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const TEST_FILE = join('server', 'test', 'deploy-package.test.mjs');
const NAME_FILTER = '배포 묶음 목록 일치와 전이 폐쇄';
const EXPECTED_TESTS = 4;

const child = spawnSync(process.execPath, ['--test', '--test-name-pattern', NAME_FILTER, TEST_FILE], {
  cwd: repoRoot,
  encoding: 'utf8',
  timeout: 240000,
  env: { ...process.env, NODE_OPTIONS: '' },
});
const out = `${child.stdout ?? ''}${child.stderr ?? ''}`;
const count = name => {
  const m = out.match(new RegExp(`^# ${name} (\\d+)$`, 'm'));
  return m ? Number(m[1]) : null;
};
const pass = count('pass');
const fail = count('fail');
const ran = count('tests');

process.stdout.write(out);
const problems = [];
if (child.status !== 0) problems.push(`자식 시험 종료 코드 ${child.status}`);
if (ran !== EXPECTED_TESTS) problems.push(`필터에 걸린 시험 수 ${ran} (기대 ${EXPECTED_TESTS})`);
if (pass !== EXPECTED_TESTS || fail !== 0) problems.push(`통과 ${pass}, 실패 ${fail} (기대 통과 ${EXPECTED_TESTS}, 실패 0)`);
if (problems.length > 0) {
  console.error(`배포 묶음 목록 검사 실패: ${problems.join('; ')}`);
  process.exit(1);
}
console.log(`배포 묶음 목록 검사 통과: ${pass}개 (lambda-pilot.sh·build-package.sh 일치, 통째 항목 없음, 빠짐 없음, 남음 없음)`);
