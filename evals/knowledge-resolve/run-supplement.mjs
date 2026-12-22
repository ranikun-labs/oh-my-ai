#!/usr/bin/env node
// RPL-574 보충 세트 실행기 (수동 실행 전용, CI 대상 아님).
//
// 사용: node evals/knowledge-resolve/run-supplement.mjs --root <prepare-docs-root.mjs로 만든 임시 루트> --out <결과 디렉터리>
//
// - 항상 --offline으로 실행한다(fetch 없음). 루트는 잠금 SHA로 고정돼 있어야 한다.
// - 실행 전후로 원본 클론을 건드리지 않는다. 임시 루트만 읽는다.
// - 각 문항의 stdout·stderr·meta를 저장하고, 잠금 SHA와 resolver가 판정한 manifest_sha를 대조한다. 다르면 종료 코드 1.
// - scorecard.json에 결정적 결과(시간·경로 없음)를 저장한다. 두 번 실행해 scorecard.json을 비교할 수 있다.
// - 판정 규칙은 eval-supplement-lib.mjs 머리말과 README.md에 있다.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCoverageAgainstLock, validateLock } from './docs-lock-lib.mjs';
import { scoreItem, summarize } from './eval-supplement-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

function optionValue(name) {
  const i = process.argv.indexOf(name);
  if (i === -1) return undefined;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : null;
}

function fail(msg, code = 1) {
  console.error(`error: ${msg}`);
  process.exit(code);
}

const rootOpt = optionValue('--root') ?? process.env.OHMYAI_EVAL_ROOT;
const outOpt = optionValue('--out');
if (!rootOpt || !outOpt) fail('usage: node evals/knowledge-resolve/run-supplement.mjs --root <임시 docs 루트> --out <결과 디렉터리>', 2);
const root = resolve(rootOpt);
if (!existsSync(root) || !statSync(root).isDirectory()) fail(`docs 루트가 디렉터리가 아니다: ${root}`, 2);
const outDir = resolve(outOpt);

const lock = JSON.parse(readFileSync(join(here, 'docs-lock.json'), 'utf8'));
const lockProblems = validateLock(lock);
if (lockProblems.length > 0) fail(`잠금 파일 형식 오류: ${lockProblems.join('; ')}`);
const set = JSON.parse(readFileSync(join(here, 'eval-set-supplement.json'), 'utf8'));

const omaSha = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
mkdirSync(outDir, { recursive: true });
if (readdirSync(outDir).length > 0) fail(`결과 디렉터리가 비어 있지 않다(덮어쓰지 않는다): ${outDir}`, 2);

const scored = [];
const actualShas = {};
let lockMismatch = null;
for (const item of set.questions) {
  const args = ['scripts/oh-my-ai.mjs', 'knowledge', 'resolve', ...item.args, '--root', root, '--offline', '--topic', item.topic, '--format', 'json'];
  const run = spawnSync('node', args, { cwd: repoRoot, encoding: 'utf8', timeout: 300000 });
  const stdout = run.stdout ?? '';
  writeFileSync(join(outDir, `${item.id}.stdout.json`), stdout, 'utf8');
  writeFileSync(join(outDir, `${item.id}.stderr.txt`), run.stderr ?? '', 'utf8');
  writeFileSync(join(outDir, `${item.id}.meta.json`), JSON.stringify({ id: item.id, exit: run.status, args: args.slice(2) }, null, 1), 'utf8');
  const stdoutSha256 = createHash('sha256').update(stdout).digest('hex');
  scored.push(scoreItem(item, { stdout, exit: run.status, error: run.error ? String(run.error.message) : undefined, stdout_sha256: stdoutSha256 }));

  // 잠금 대조: 결과를 낸 레포의 manifest_sha가 잠금 SHA와 같아야 한다.
  try {
    const doc = JSON.parse(stdout);
    const subset = { repos: lock.repos.filter(r => doc.coverage && doc.coverage[r.id] && ['ok', 'offline', 'stale_clone'].includes(doc.coverage[r.id].state)) };
    for (const r of subset.repos) actualShas[r.id] = doc.coverage[r.id].manifest_sha;
    const mism = checkCoverageAgainstLock(subset, doc.coverage);
    if (mism.length > 0 && !lockMismatch) lockMismatch = { item: item.id, mism };
  } catch {
    // JSON이 아니면 채점기가 NOT_RUN으로 처리한다.
  }
  console.log(`${item.id} exit=${run.status}`);
}

if (lockMismatch) {
  writeFileSync(join(outDir, 'lock-mismatch.json'), JSON.stringify(lockMismatch, null, 1), 'utf8');
  fail(`잠금 SHA와 resolver가 본 SHA가 다르다(${lockMismatch.item}): ${lockMismatch.mism.map(m => `${m.id} ${m.reason}`).join('; ')}. 임시 루트를 다시 준비한다.`);
}

const summary = summarize(scored);
const scorecard = {
  schema_version: 1,
  set: set.name,
  oh_my_ai_sha: omaSha,
  docs_lock: Object.fromEntries(lock.repos.map(r => [r.id, r.sha])),
  docs_resolved_sha: actualShas,
  counts: { total: summary.total, PASS: summary.PASS, PARTIAL: summary.PARTIAL, FAIL: summary.FAIL, NOT_RUN: summary.NOT_RUN },
  items: summary.items,
};
writeFileSync(join(outDir, 'scorecard.json'), JSON.stringify(scorecard, null, 1) + '\n', 'utf8');
console.log(JSON.stringify(scorecard.counts));
for (const it of summary.items) console.log(`${it.id}\t${it.status}\t${it.include_hits ?? ''}\t${it.reason ?? ''}`);
