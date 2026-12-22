#!/usr/bin/env node
// RPL-574 docs 잠금 검사 단위 테스트. 네트워크와 docs 클론이 필요 없다.
// 임시 git 저장소(로컬 fixture)로 임시 루트 준비기의 성공·잠금 불일치·SHA 없음 경로만 검사한다.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCoverageAgainstLock, missingShaMessage, validateLock } from '../evals/knowledge-resolve/docs-lock-lib.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lockPath = join(repoRoot, 'evals/knowledge-resolve/docs-lock.json');
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failures += 1;
    console.log(`FAIL ${name}: ${e.message}`);
  }
}

const lock = JSON.parse(readFileSync(lockPath, 'utf8'));

check('실제 docs-lock.json은 형식 검사를 통과한다', () => {
  assert.deepEqual(validateLock(lock), []);
  assert.equal(lock.repos.length, 4);
});

check('음성: SHA가 40자리 소문자 16진수가 아니면 형식 오류', () => {
  const bad = { schema_version: 1, repos: [{ id: 'x-docs', remote: 'https://github.com/o/x', branch: 'main', sha: 'ABC' }] };
  assert.ok(validateLock(bad).some(p => p.includes('sha')));
});

check('음성: 원격 URL이 https github 형식이 아니면 오류(자격 증명 포함 URL 차단)', () => {
  const bad = { schema_version: 1, repos: [{ id: 'x-docs', remote: 'https://user:token@github.com/o/x', branch: 'main', sha: SHA_A }] };
  assert.ok(validateLock(bad).some(p => p.includes('remote')));
});

check('음성: id 중복과 빈 repos는 오류', () => {
  const dup = { schema_version: 1, repos: [{ id: 'x-docs', remote: 'https://github.com/o/x', branch: 'main', sha: SHA_A }, { id: 'x-docs', remote: 'https://github.com/o/x', branch: 'main', sha: SHA_B }] };
  assert.ok(validateLock(dup).some(p => p.includes('중복')));
  assert.ok(validateLock({ schema_version: 1, repos: [] }).length > 0);
});

check('음성: 잠금 불일치(resolver가 본 SHA가 다르면) 보고된다', () => {
  const { mismatches, resolved } = checkCoverageAgainstLock(
    { repos: [{ id: 'x-docs', sha: SHA_A }] },
    { 'x-docs': { state: 'offline', manifest_sha: SHA_B } },
  );
  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0].id, 'x-docs');
  assert.equal(resolved['x-docs'], SHA_B);
});

check('양성: 잠금과 같은 SHA(offline·stale_clone 포함)는 불일치 없음', () => {
  const { mismatches } = checkCoverageAgainstLock({ repos: [{ id: 'x-docs', sha: SHA_A }] }, { 'x-docs': { state: 'stale_clone', manifest_sha: SHA_A } });
  assert.deepEqual(mismatches, []);
});

check('음성: 조회한 레포 중 일부가 unreachable이면 대조 불가로 불일치', () => {
  const { mismatches } = checkCoverageAgainstLock(
    { repos: [{ id: 'x-docs', sha: SHA_A }, { id: 'y-docs', sha: SHA_B }] },
    { 'x-docs': { state: 'offline', manifest_sha: SHA_A }, 'y-docs': { state: 'unreachable', manifest_sha: null } },
  );
  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0].id, 'y-docs');
  assert.ok(mismatches[0].reason.includes('대조 불가'));
});

check('음성: 조회한 레포가 잠금 파일에 없으면 불일치', () => {
  const { mismatches } = checkCoverageAgainstLock({ repos: [{ id: 'x-docs', sha: SHA_A }] }, { 'z-docs': { state: 'ok', manifest_sha: SHA_A } });
  assert.equal(mismatches.length, 1);
});

check('음성: 조회 결과가 비어 있으면(검증된 레포 0개) 불일치로 본다', () => {
  const { mismatches } = checkCoverageAgainstLock({ repos: [{ id: 'x-docs', sha: SHA_A }] }, {});
  assert.equal(mismatches.length, 1);
});

check('SHA 없음 메시지는 레포 id와 SHA, 조치를 담는다', () => {
  const msg = missingShaMessage('x-docs', SHA_A);
  assert.ok(msg.includes('x-docs') && msg.includes(SHA_A) && msg.includes('fetch'));
});

// 임시 루트 준비기 end-to-end: 로컬 fixture 저장소만 쓴다(네트워크 없음).
const tmp = mkdtempSync(join(tmpdir(), 'rpl574-lock-'));
try {
  const src = join(tmp, 'src');
  const dst = join(tmp, 'dst');
  mkdirSync(join(src, 'fixture-docs'), { recursive: true });
  const repo = join(src, 'fixture-docs');
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-q', '-m', 'init']);
  const sha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', repo, 'update-ref', 'refs/remotes/origin/main', sha]);
  const fixtureLock = (s) => {
    const p = join(tmp, `lock-${s.slice(0, 4)}.json`);
    writeFileSync(p, JSON.stringify({ schema_version: 1, repos: [{ id: 'fixture-docs', remote: 'https://github.com/example-org/fixture-docs', branch: 'main', sha: s }] }));
    return p;
  };
  const prepare = (lockFile, out) => spawnSync('node', [join(repoRoot, 'evals/knowledge-resolve/prepare-docs-root.mjs'), '--src', src, '--out', out, '--lock', lockFile], { encoding: 'utf8' });

  check('양성: 잠긴 SHA로 임시 루트를 만들고 origin/main이 잠금과 같다', () => {
    const r = prepare(fixtureLock(sha), join(tmp, 'ok-root'));
    assert.equal(r.status, 0, r.stderr);
    const got = execFileSync('git', ['-C', join(tmp, 'ok-root', 'fixture-docs'), 'rev-parse', 'origin/main'], { encoding: 'utf8' }).trim();
    assert.equal(got, sha);
    const url = execFileSync('git', ['-C', join(tmp, 'ok-root', 'fixture-docs'), 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
    assert.equal(url, 'https://github.com/example-org/fixture-docs');
  });

  check('음성: 잠긴 SHA가 원본 클론에 없으면 명확한 오류로 실패하고 출력을 만들지 않는다', () => {
    const out = join(tmp, 'missing-root');
    const r = prepare(fixtureLock(SHA_B), out);
    assert.notEqual(r.status, 0);
    assert.ok(r.stderr.includes('클론에 없다'), r.stderr);
    assert.equal(spawnSync('test', ['-e', join(out, 'fixture-docs')]).status, 1);
  });

  check('음성: 출력 디렉터리가 비어 있지 않으면 덮어쓰지 않고 실패한다', () => {
    const out = join(tmp, 'nonempty');
    mkdirSync(out);
    writeFileSync(join(out, 'keep.txt'), 'x');
    const r = prepare(fixtureLock(sha), out);
    assert.notEqual(r.status, 0);
    assert.equal(readFileSync(join(out, 'keep.txt'), 'utf8'), 'x');
  });

  check('원본 fixture 저장소의 HEAD와 브랜치는 준비 후에도 그대로다', () => {
    const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.equal(head, sha);
    assert.equal(execFileSync('git', ['-C', repo, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), 'main');
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`\n${failures}개 실패`);
  process.exit(1);
}
console.log('\n모든 잠금 검사 테스트 통과');
