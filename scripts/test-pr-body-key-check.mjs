// RPL-403: PR 제목·본문 Jira 키 대조 안내 검사(pr-body-key-check)의 테스트.
// 경고 판정 함수와 CLI 종료 코드를 확인한다. 안내 전용이므로 경고가 있어도 종료 코드는 0이어야 한다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkPrBodyKeys, extractKeys } from './pr-body-key-check.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const script = path.join(here, 'pr-body-key-check.mjs');

// 1. 키 추출: 중복 제거, 소문자 형태 제외
assert.deepEqual(extractKeys('RPL-403 fix RPL-403 and rpl-9'), ['RPL-403']);
assert.deepEqual(extractKeys(''), []);
assert.deepEqual(extractKeys(undefined), []);

// 2. 일치: 경고 없음
assert.deepEqual(checkPrBodyKeys({ title: 'fix(harness): RPL-403 본문 충돌 방지', body: 'Jira: RPL-403' }), []);

// 3. 불일치(#359 사고 형태): 제목 RPL-403, 본문 RPL-387
{
  const w = checkPrBodyKeys({ title: 'fix: RPL-403 x', body: 'Jira RPL-387 내용' });
  assert.equal(w.length, 2, 'primary mismatch and extra key should both be reported');
  assert.match(w[0], /RPL-403.*본문에 없고.*RPL-387/);
  assert.match(w[1], /본문에만 있는 키: RPL-387/);
}

// 4. 본문에 키 없음
assert.match(checkPrBodyKeys({ title: 'RPL-403 x', body: '키 없음' })[0], /본문에 없다/);

// 5. 제목에 키 없음, 본문에만 있음
assert.match(checkPrBodyKeys({ title: 'no key', body: 'RPL-403' })[0], /제목에 Jira 키가 없는데/);

// 6. 둘 다 없음: 경고 없음
assert.deepEqual(checkPrBodyKeys({ title: 'chore', body: 'none' }), []);

// 7. 제목 키가 본문에 있고 참조 키가 추가로 있으면 참조 안내만
{
  const w = checkPrBodyKeys({ title: 'RPL-403', body: 'RPL-403, 근거 RPL-290' });
  assert.equal(w.length, 1);
  assert.match(w[0], /본문에만 있는 키: RPL-290/);
}

// 8. CLI: 불일치여도 종료 코드 0, 인자 누락·파일 없음은 2
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpl403-'));
try {
  const bodyFile = path.join(dir, 'body.md');
  fs.writeFileSync(bodyFile, 'Jira RPL-387');
  const mismatch = spawnSync(process.execPath, [script, '--title', 'RPL-403 x', '--body-file', bodyFile], { encoding: 'utf8' });
  assert.equal(mismatch.status, 0, 'advisory must exit 0 on mismatch');
  assert.match(mismatch.stdout, /경고\(advisory\)/);

  const match = spawnSync(process.execPath, [script, '--title', 'RPL-387 x', '--body-file', bodyFile], { encoding: 'utf8' });
  assert.equal(match.status, 0);
  assert.match(match.stdout, /경고 없음/);

  const missingArg = spawnSync(process.execPath, [script, '--title', 'x'], { encoding: 'utf8' });
  assert.equal(missingArg.status, 2, 'missing --body-file must exit 2');

  const missingFile = spawnSync(process.execPath, [script, '--title', 'x', '--body-file', path.join(dir, 'nope.md')], { encoding: 'utf8' });
  assert.equal(missingFile.status, 2, 'unreadable body file must exit 2');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

// 9. RPL-392 --branch: 브랜치 키와 제목 키가 다르면 경고
{
  const w = checkPrBodyKeys({ title: 'RPL-403 x', body: 'RPL-403', branch: 'feat/RPL-387-y' });
  assert.equal(w.length, 1);
  assert.match(w[0], /브랜치 키 RPL-387 과\(와\) 제목 키 RPL-403/);
}

// 10. RPL-392 --branch: 같은 키면 경고 없음
assert.deepEqual(checkPrBodyKeys({ title: 'feat: RPL-403 x', body: 'RPL-403', branch: 'feat/RPL-403-x' }), []);

// 11. RPL-392: 본문 첫 키가 기준 키와 다르고 기준 키는 본문에 있으면 경고
{
  const w = checkPrBodyKeys({ title: 'RPL-403 x', body: 'RPL-290 근거, 작업 RPL-403' });
  assert.equal(w.length, 2, 'extra key and first-key mismatch');
  assert.match(w[1], /본문 첫 키 RPL-290 이\(가\) 기준 키 RPL-403/);
}

// 12. RPL-392: 제목 키가 없으면 브랜치 키가 기준이 되고, 브랜치 경고는 제목 키가 있을 때만 낸다
assert.deepEqual(checkPrBodyKeys({ title: 'no key', body: 'none', branch: 'feat/RPL-403-x' }), []);

// 13. RPL-392 CLI: --branch 불일치도 종료 코드 0
{
  const dir13 = fs.mkdtempSync(path.join(os.tmpdir(), 'rpl392-branch-'));
  try {
    const bodyFile13 = path.join(dir13, 'body.md');
    fs.writeFileSync(bodyFile13, 'RPL-403 body');
    const r = spawnSync(process.execPath, [script, '--title', 'RPL-403 x', '--body-file', bodyFile13, '--branch', 'feat/RPL-387-y'], { encoding: 'utf8' });
    assert.equal(r.status, 0, 'branch mismatch is advisory');
    assert.match(r.stdout, /브랜치 키 RPL-387/);
  } finally {
    fs.rmSync(dir13, { recursive: true, force: true });
  }
}

// 음성 자기검증: 경고 판정을 항상 빈 배열로 만들면 불일치 케이스가 실패해야 한다.
assert.throws(() => assert.deepEqual(checkPrBodyKeys({ title: 'RPL-403', body: 'RPL-387' }), []));

console.log('test-pr-body-key-check: PASS');
