#!/usr/bin/env node
// RPL-574 조회 품질 평가 러너 (수동 실행 전용).
// CI 대상이 아니다. docs 클론이 있는 루트가 필요하다.
//
// 사용:
//   node evals/knowledge-resolve/run-eval.mjs --root <docs 클론 부모 디렉터리> --out <결과 디렉터리>
//   또는 환경 변수 OHMYAI_EVAL_ROOT=<루트> node evals/knowledge-resolve/run-eval.mjs --out <결과 디렉터리>
//   --allow-unreachable: 모든 레포 접근 불가 문항이 있어도 종료 코드 0으로 끝낸다(기본은 1).
//   --offline: resolver에 --offline을 넘겨 fetch 없이 실행한다. 잠금 재현에는 prepare-docs-root.mjs로 만든 루트와 함께 쓴다.
//   --lock-check: (--offline과 함께) 재지정 루트 문항이 조회한 레포 전체를 docs-lock.json과 대조한다. 불일치면 종료 코드 1.
//                 resolver가 본 SHA는 결과 디렉터리의 resolved-sha.json에 남는다. 기본 실행의 동작과 종료 코드는 바뀌지 않는다.
//
// 각 문항의 args·topic을 `knowledge resolve`에 넘기고 원시 stdout·stderr·종료 코드를 저장한다.
// eval-set.json은 읽기만 한다. 실행 시 --root 값(기록된 /home/user)만 지정한 루트로 바꾼다.
// PASS/PARTIAL/FAIL 판정은 사람이 기대값과 대조해 baseline 문서에 기록한다. 러너는 판정하지 않는다.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyRootOverride, nonAccessStates, noRepoProducedResults, resolveRootOverride } from './eval-runner-lib.mjs';
import { checkCoverageAgainstLock } from './docs-lock-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

function optionValue(name) {
  const i = process.argv.indexOf(name);
  if (i === -1) return undefined;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : null;
}

const outOpt = optionValue('--out');
if (!outOpt) {
  console.error('usage: node evals/knowledge-resolve/run-eval.mjs [--root <docs 루트>] --out <결과 디렉터리> [--allow-unreachable]');
  console.error('       또는 OHMYAI_EVAL_ROOT=<docs 루트>');
  process.exit(2);
}
const rootOpt = optionValue('--root');
if (rootOpt === null) {
  console.error('error: --root 뒤에 디렉터리 경로가 필요하다.');
  process.exit(2);
}
// 상대 경로는 여기서 한 번만 절대 경로로 바꾼다. 아래 존재 확인과 자식 프로세스 인자가 같은 값을 쓴다.
const rawOverride = rootOpt ?? process.env.OHMYAI_EVAL_ROOT ?? null;
const override = rawOverride === null ? null : resolveRootOverride(rawOverride, process.cwd());
if (override !== null) {
  if (!existsSync(override) || !statSync(override).isDirectory()) {
    console.error(`error: docs 루트가 디렉터리가 아니다: ${override}`);
    process.exit(2);
  }
}
const allowUnreachable = process.argv.includes('--allow-unreachable');
const offline = process.argv.includes('--offline');
const outDir = resolve(outOpt);
mkdirSync(outDir, { recursive: true });

const evalSet = JSON.parse(readFileSync(join(repoRoot, 'evals/knowledge-resolve/eval-set.json'), 'utf8'));
const unreachableIds = [];
const staleIds = new Map();
// --lock-check: 재지정 루트(targetsRoot) 문항이 조회한 레포 전체를 docs-lock.json과 대조한다. 기본 실행에서는 꺼져 있다.
const lockCheck = process.argv.includes('--lock-check');
if (lockCheck && !offline) {
  console.error('error: --lock-check는 --offline과 함께 쓴다(fetch 후에는 잠긴 SHA와 비교할 수 없다).');
  process.exit(2);
}
const lock = lockCheck ? JSON.parse(readFileSync(join(repoRoot, 'evals/knowledge-resolve/docs-lock.json'), 'utf8')) : null;
const resolvedSha = {};
const lockMismatches = [];
for (const q of evalSet.questions) {
  const { args: rootArgs, targetsRoot } = applyRootOverride(q.args, override);
  const args = ['scripts/oh-my-ai.mjs', 'knowledge', 'resolve', ...rootArgs, ...(offline ? ['--offline'] : []), '--topic', q.topic, '--format', 'json'];
  const run = spawnSync('node', args, { cwd: repoRoot, encoding: 'utf8', timeout: 300000 });
  const stdout = run.stdout ?? '';
  writeFileSync(join(outDir, `${q.id}.stdout.json`), stdout, 'utf8');
  writeFileSync(join(outDir, `${q.id}.stderr.txt`), run.stderr ?? '', 'utf8');
  writeFileSync(join(outDir, `${q.id}.meta.json`), JSON.stringify({ id: q.id, exit: run.status, args }, null, 1), 'utf8');
  console.log(`${q.id} exit=${run.status}`);
  // 잠금 대조 대상: 재지정 루트 문항만. Q19(의도한 잘못된 루트)는 targetsRoot가 아니고, Q21(exit 2)은 JSON이 없어 빠진다.
  if (lock && targetsRoot) {
    let doc = null;
    try {
      doc = JSON.parse(stdout);
    } catch {
      doc = null;
    }
    if (doc && doc.coverage) {
      const { mismatches, resolved } = checkCoverageAgainstLock(lock, doc.coverage);
      resolvedSha[q.id] = resolved;
      if (mismatches.length > 0) lockMismatches.push({ id: q.id, mismatches });
    }
  }
  // 재지정 대상 문항에서 결과를 낸 레포가 하나도 없으면(접근 불가·구성 문제로 전부 제외) 정상 결과로 보이지 않게 실패로 본다.
  if (targetsRoot && noRepoProducedResults(stdout) === true) unreachableIds.push(q.id);
  // offline·stale_clone(일시적 연결 문제)은 결과가 있으므로 실패가 아니라 요약 NOTE만 남긴다.
  const transient = nonAccessStates(stdout).filter(s => s === 'offline' || s === 'stale_clone');
  if (transient.length > 0) staleIds.set(q.id, transient);
}

if (staleIds.size > 0) {
  const summary = [...staleIds].map(([id, st]) => `${id}(${st.join('/')})`).join(', ');
  console.error(`NOTE: 최신 원격과 대조되지 않은 레포(offline·stale_clone)가 있는 문항 ${staleIds.size}개(결과는 로컬 기준, 실행은 계속): ${summary}`);
}

if (lock) {
  // resolver가 본 SHA를 결과 디렉터리의 별도 파일로 남긴다. 기존 stdout·stderr·meta 형식은 그대로다.
  writeFileSync(join(outDir, 'resolved-sha.json'), JSON.stringify(resolvedSha, null, 1) + '\n', 'utf8');
  if (lockMismatches.length > 0) {
    writeFileSync(join(outDir, 'lock-mismatch.json'), JSON.stringify(lockMismatches, null, 1), 'utf8');
    console.error(`ERROR: 잠금 SHA와 다른 문항이 ${lockMismatches.length}개: ${lockMismatches.map(m => m.id).join(', ')}. 임시 루트를 다시 준비한다.`);
    process.exit(1);
  }
}

if (unreachableIds.length > 0) {
  console.error(`WARN: 결과를 낸 docs 레포가 없는 문항 ${unreachableIds.length}개(접근 불가·구성 문제로 모두 제외): ${unreachableIds.join(', ')}`);
  console.error('WARN: docs 클론이 루트 아래에 있는지 확인한다(<루트>/<레포 id>). 이 실행 결과는 기준점과 비교하지 않는다.');
  if (!allowUnreachable) process.exit(1);
}
