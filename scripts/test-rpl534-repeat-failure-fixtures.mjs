#!/usr/bin/env node
// RPL-534 회귀 시나리오 픽스처 5개. MCP 작업에서 실제로 반복된 실패 패턴을 합성 데이터로 재현한다.
// 실패 판정은 scripts/lib/f4-execution-capability.mjs의 decideRepeatFailure와 실패 지문을 재사용한다.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decideRepeatFailure, decideTwoFailureStop } from './lib/f4-execution-capability.mjs';
import { analyzeTestContractChanges, parseUnifiedDiff } from './ci/check-test-contract-changes.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const NO_CLAIM_NO_DISPATCH = Object.freeze({ claim_status: 'NOT_ACQUIRED', dispatch_status: 'NOT_RUN' });
const PASS = [];

function pass(id, label) {
  PASS.push(id);
  process.stdout.write(`passed: ${id} ${label}\n`);
}

const sha = (ch) => ch.repeat(40);

// 시나리오 1: Writer가 아무 진척 없이 끝나는 일이 같은 원인으로 반복된다.
// 실패 문구가 매번 조금씩 달라도 invariant_key가 같으면 두 번째에서 정지해야 한다.
{
  const invariant = 'writer:no-progress:RPL-534-scope';
  const first = {
    class: 'code',
    failure_fingerprint: 'writer ended with no diff (run 1)',
    invariant_key: invariant,
    tree_sha: sha('a'),
  };
  const second = { ...first, failure_fingerprint: 'writer ended with no diff (run 2, reworded)', tree_sha: sha('a') };
  const ok = decideRepeatFailure({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: first,
    candidate: { tree_sha: sha('b') },
    previous_failures: [],
  });
  assert.equal(ok.retry_allowed, true);
  const stop = decideRepeatFailure({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: second,
    candidate: { tree_sha: sha('c') },
    previous_failures: [first],
  });
  assert.equal(stop.status, 'STOP');
  assert.equal(stop.code, 'TWO_FAILURE_STOP');
  assert.equal(stop.retry_allowed, false);
  assert.equal(stop.occurrences, 2);
  pass('FX-RPL534-WRITER-NO-PROGRESS', '무진척 종료가 같은 invariant로 2회 반복되면 정지');
}

// 시나리오 2: 같은 MAJOR 지적이 수정 후에도 다음 라운드에 다시 나온다.
// 수정으로 tree가 바뀌어도 같은 원인이면 세 번째 수정으로 넘어가지 않고 두 번째에서 멈춘다.
{
  const finding = {
    class: 'code',
    failure_fingerprint: 'review MAJOR: gate scope unclear',
    invariant_key: 'review:MAJOR:gate-scope-unclear',
    tree_sha: sha('1'),
  };
  const round2 = { ...finding, failure_fingerprint: 'review MAJOR: gate scope still unclear', tree_sha: sha('2') };
  const result = decideRepeatFailure({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: round2,
    candidate: { tree_sha: sha('3') },
    previous_failures: [finding],
  });
  assert.equal(result.code, 'TWO_FAILURE_STOP');
  assert.equal(result.retry_allowed, false);
  // 문구가 달라도 invariant_key로 묶인다는 점이 핵심이다. 키가 없으면 셀 수 없어 fail closed.
  const missingKey = decideTwoFailureStop({ failure: { class: 'code', failure_fingerprint: 'x' } });
  assert.equal(missingKey.code, 'INVARIANT_KEY_MISSING');
  pass('FX-RPL534-REPEAT-MAJOR', '같은 MAJOR 지적 2회째에서 정지, invariant_key 없으면 fail closed');
}

// 시나리오 3: 테스트 기대값만 바꾸는 변경은 CI 검사가 잡고, 근거 줄이 있으면 통과시킨다.
{
  const diffText = [
    'diff --git a/scripts/test-sample-contract.mjs b/scripts/test-sample-contract.mjs',
    'index 1111111..2222222 100644',
    '--- a/scripts/test-sample-contract.mjs',
    '+++ b/scripts/test-sample-contract.mjs',
    '@@ -10 +10 @@',
    '-assert.equal(result.status, "BLOCKED");',
    '+assert.equal(result.status, "READY");',
  ].join('\n');
  const files = parseUnifiedDiff(diffText);
  // B안(Owner 결정): 기대값 변경은 ADVISORY다. 근거 줄 유무와 무관하게 CI는 통과하고 finding만 출력한다.
  const noReason = analyzeTestContractChanges(files, ['fix: adjust expectation']);
  assert.equal(noReason.status, 'PASS');
  assert.equal(noReason.violations[0].code, 'EXPECTATION_ONLY_CHANGE');
  assert.equal(noReason.violations[0].severity, 'ADVISORY');
  const withReason = analyzeTestContractChanges(files, [
    'fix: adjust expectation\n\n테스트 계약 변경 근거: 정책 변경으로 기대 상태가 바뀜\n',
  ]);
  assert.equal(withReason.status, 'PASS');
  assert.equal(withReason.violations[0].severity, 'ADVISORY');
  pass('FX-RPL534-EXPECTATION-ONLY', '기대값만 바뀐 테스트 변경은 ADVISORY finding으로 출력하고 CI는 통과(B안 정합화)');
}

// 시나리오 4: CI가 실패한 뒤 같은 지시로 재시도한다. 코드(tree)가 그대로면 재시도하지 않는다.
{
  const failure = {
    class: 'code',
    failure_fingerprint: 'ci: test-foo assertion failed',
    invariant_key: 'ci:test-foo:assertion',
    tree_sha: sha('d'),
  };
  const sameTree = decideRepeatFailure({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure,
    candidate: { tree_sha: sha('d') },
    previous_failures: [],
  });
  assert.equal(sameTree.code, 'SAME_CODE_TREE');
  assert.equal(sameTree.retry_allowed, false);
  // 같은 지시를 한 번 더 받아 실패하면 원인 반복으로 정지한다.
  const repeated = decideRepeatFailure({
    attempt_boundary: NO_CLAIM_NO_DISPATCH,
    failure: { ...failure, tree_sha: sha('e') },
    candidate: { tree_sha: sha('f') },
    previous_failures: [failure],
  });
  assert.equal(repeated.code, 'TWO_FAILURE_STOP');
  pass('FX-RPL534-CI-RETRY-SAME-INSTRUCTION', '같은 tree 재시도와 같은 원인 2회째 실패를 정지');
}

// 시나리오 5: 출시 차단 발견이 묶음 종료까지 밀리지 않도록 즉시 보고 표에 있어야 한다.
// 표는 안내 문서이므로 이 검사는 문서 존재만 확인한다(런타임 강제 아님).
{
  const doc = readFileSync(join(here, '..', 'docs', 'harness', 'batch-report-composition.md'), 'utf8');
  const releaseRow = doc.split('\n').find(line => line.startsWith('| 출시 차단(release blocker)'));
  const repeatRow = doc.split('\n').find(line => line.startsWith('| 같은 원인 반복 한도 도달'));
  assert.ok(releaseRow, 'release blocker row missing');
  assert.match(releaseRow, /지연 금지/);
  assert.ok(repeatRow, 'repeat limit row missing');
  assert.match(repeatRow, /지연 금지/);
  pass('FX-RPL534-RELEASE-BLOCKER-IMMEDIATE', '출시 차단과 반복 한도 도달이 즉시 보고 표에 있고 지연 금지');
}

process.stdout.write(`RPL-534 repeat-failure fixtures: ${PASS.length} passed\n`);
