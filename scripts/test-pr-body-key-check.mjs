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

// 음성 자기검증: 경고 판정을 항상 빈 배열로 만들면 불일치 케이스가 실패해야 한다.
assert.throws(() => assert.deepEqual(checkPrBodyKeys({ title: 'RPL-403', body: 'RPL-387' }), []));

console.log('test-pr-body-key-check: PASS');
