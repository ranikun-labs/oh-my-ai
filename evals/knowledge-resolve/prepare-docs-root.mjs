#!/usr/bin/env node
// RPL-574 재현용 임시 docs 루트 준비기 (수동 실행 전용, CI 대상 아님).
//
// 사용: node evals/knowledge-resolve/prepare-docs-root.mjs --src <원본 클론 부모 디렉터리> --out <임시 루트(없거나 빈 디렉터리)>
//
// 동작:
//  - docs-lock.json의 각 레포에 대해 원본 클론(<src>/<id>)에서 잠긴 SHA 커밋이 있는지 확인한다(네트워크 없음).
//  - <out>/<id>에 원본을 로컬 복제(--no-checkout)하고, origin URL을 잠금의 remote로 바꾼다.
//  - refs/remotes/origin/<branch>를 잠긴 SHA로 맞춘 뒤 다시 읽어 일치하는지 확인한다.
//  - 원본 클론의 작업 트리·브랜치·ref는 바꾸지 않는다(읽기만 한다). 임시 복제본만 바꾼다.
// 결과 루트는 run-eval.mjs·run-supplement.mjs에 --root <out>로 넘기고 --offline으로 실행한다.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { missingShaMessage, validateLock } from './docs-lock-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function optionValue(name) {
  const i = process.argv.indexOf(name);
  if (i === -1) return undefined;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : null;
}

function git(args, opts = {}) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

function fail(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

const srcOpt = optionValue('--src');
const outOpt = optionValue('--out');
const lockOpt = optionValue('--lock') ?? join(here, 'docs-lock.json');
if (!srcOpt || !outOpt || lockOpt === null) {
  console.error('usage: node evals/knowledge-resolve/prepare-docs-root.mjs --src <원본 클론 부모> --out <임시 루트> [--lock <파일>]');
  process.exit(2);
}
const srcRoot = resolve(srcOpt);
const outRoot = resolve(outOpt);
const lock = JSON.parse(readFileSync(resolve(lockOpt), 'utf8'));
const problems = validateLock(lock);
if (problems.length > 0) fail(`잠금 파일 형식 오류:\n  - ${problems.join('\n  - ')}`);

// 1) 원본에 잠긴 SHA가 모두 있는지 먼저 확인한다. 하나라도 없으면 아무 것도 만들지 않는다.
for (const r of lock.repos) {
  const src = join(srcRoot, r.id);
  if (!existsSync(src) || !statSync(src).isDirectory()) fail(`원본 클론이 없다: ${src}`);
  try {
    git(['-C', src, 'cat-file', '-e', `${r.sha}^{commit}`]);
  } catch {
    fail(missingShaMessage(r.id, r.sha));
  }
}

// 2) 출력 디렉터리는 없거나 비어 있어야 한다(기존 파일을 덮어쓰지 않는다).
mkdirSync(outRoot, { recursive: true });
if (readdirSync(outRoot).length > 0) fail(`출력 디렉터리가 비어 있지 않다: ${outRoot}`);

// 3) 잠긴 SHA로 고정된 임시 클론을 만든다.
const summary = [];
for (const r of lock.repos) {
  const src = join(srcRoot, r.id);
  const dst = join(outRoot, r.id);
  // 원본의 모든 ref(heads·원격 추적 ref)에서 객체를 가져온다. clone은 heads만 가져와서 origin/<branch> 대상 SHA가 빠질 수 있다.
  git(['init', '--quiet', dst]);
  git(['-C', dst, 'fetch', '--quiet', '--no-tags', src, '+refs/*:refs/source/*']);
  git(['-C', dst, 'remote', 'add', 'origin', r.remote]);
  git(['-C', dst, 'update-ref', `refs/remotes/origin/${r.branch}`, r.sha]);
  const actual = git(['-C', dst, 'rev-parse', '--verify', '--quiet', `origin/${r.branch}^{commit}`]);
  if (actual !== r.sha) fail(`${r.id}: 임시 클론의 origin/${r.branch}(${actual})가 잠금(${r.sha})과 다르다.`);
  const url = git(['-C', dst, 'remote', 'get-url', 'origin']);
  if (url !== r.remote) fail(`${r.id}: origin URL이 잠금과 다르다.`);
  summary.push({ id: r.id, sha: r.sha });
}

console.log(JSON.stringify({ root: outRoot, repos: summary }, null, 1));
