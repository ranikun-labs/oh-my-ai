#!/usr/bin/env node
// RPL-574 조회 품질 평가 러너 (수동 실행 전용).
// CI 대상이 아니다. 로컬 docs 클론(문항 args의 --root 경로)이 있어야 실행된다.
// 사용: node evals/knowledge-resolve/run-eval.mjs --out <결과 디렉터리>
// 각 문항의 args·topic을 그대로 `knowledge resolve`에 넘기고, 원시 stdout·stderr·종료 코드를 저장한다.
// PASS/PARTIAL/FAIL 판정은 사람이 기대값과 대조해 baseline 문서에 기록한다. 이 러너는 판정하지 않는다.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const outIndex = process.argv.indexOf('--out');
if (outIndex === -1 || !process.argv[outIndex + 1]) {
  console.error('usage: node evals/knowledge-resolve/run-eval.mjs --out <결과 디렉터리>');
  process.exit(2);
}
const outDir = resolve(process.argv[outIndex + 1]);
mkdirSync(outDir, { recursive: true });

const evalSet = JSON.parse(readFileSync(join(repoRoot, 'evals/knowledge-resolve/eval-set.json'), 'utf8'));
for (const q of evalSet.questions) {
  const args = ['scripts/oh-my-ai.mjs', 'knowledge', 'resolve', ...q.args, '--topic', q.topic, '--format', 'json'];
  const run = spawnSync('node', args, { cwd: repoRoot, encoding: 'utf8', timeout: 300000 });
  writeFileSync(join(outDir, `${q.id}.stdout.json`), run.stdout ?? '', 'utf8');
  writeFileSync(join(outDir, `${q.id}.stderr.txt`), run.stderr ?? '', 'utf8');
  writeFileSync(join(outDir, `${q.id}.meta.json`), JSON.stringify({ id: q.id, exit: run.status, args }, null, 1), 'utf8');
  console.log(`${q.id} exit=${run.status}`);
}
