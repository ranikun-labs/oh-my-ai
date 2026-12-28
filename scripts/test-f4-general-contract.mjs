// RPL-120: F4 비개발 목표의 공통 실행 계약(references/general-execution-contract.md) 회귀 테스트.
// 이 테스트는 문구 존재와 파일 링크, 배포·노출 경로 포함만 정적으로 확인한다.
// 문구가 있다고 해서 권한 강제나 Runtime 적용이 증명되지 않는다. 런타임 적용은 NOT_RUN 이다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverSkills } from './lib/skill-discovery.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

const skillRel = 'skills/adaptive-goal-closure/SKILL.md';
const refRel = 'skills/adaptive-goal-closure/references/general-execution-contract.md';
const skill = read(skillRel);
const ref = read(refRel);

// 1) SKILL.md 포인터와 링크 대상 파일 존재
assert.ok(skill.includes('## Non-development objectives'), 'SKILL.md pointer section missing');
assert.ok(skill.includes('references/general-execution-contract.md'), 'SKILL.md does not link the reference');
const linked = [...skill.matchAll(/references\/([A-Za-z0-9._-]+\.md)/g)].map(m => m[1]);
for (const name of new Set(linked)) {
  assert.ok(fs.existsSync(path.join(root, 'skills/adaptive-goal-closure/references', name)), 'linked reference missing: ' + name);
}
assert.ok(fs.existsSync(path.join(root, refRel)), 'reference file missing');

// 2) 기존 F4 금지어와 기존 게이트 문구 유지 (scripts/test-writer-agent-tools.mjs f4Forbidden 와 같은 목록)
for (const term of ['mark that Lane BLOCKED', 'do not dispatch or resume']) {
  assert.ok(!skill.includes(term) && !ref.includes(term), 'blocking wording present: ' + term);
}
for (const heading of ['## Mandatory execution-role isolation', '## Goal Closure loop (bounded)', '## Parallel result reporting', '## Remote mutation and completion gates', '## F1 result / checkpoint']) {
  assert.ok(skill.includes(heading), 'existing F4 heading missing: ' + heading);
}

// 2-1) 중단·재개 절이 "No Main takeover"의 예외로 읽히지 않는다 (PR 799 검수 F1).
const stopStart = skill.indexOf('## Stop record and resume');
assert.ok(stopStart >= 0, 'stop/resume section missing');
const stopSection = skill.slice(stopStart, skill.indexOf('\n## ', stopStart + 1));
assert.ok(stopSection.includes('Writer work is never taken over'), 'stop/resume section must keep No Main takeover');
assert.ok(stopSection.includes('record that Lane as BLOCKED with its resume condition'), 'missing dispatch permission must block the Lane');
assert.ok(!/when Main does it directly \([^)]*no dispatch permission/.test(stopSection), 'missing dispatch permission must not allow direct Main work');

// 3) 4개 권한 범주와 개발 gate 유지 문구
const categoryTerms = [
  'Personal or sensitive data',
  'External transmission',
  'Remote writes outside Jira and Git',
  'Irreversible external effect',
];
for (const term of categoryTerms) assert.ok(ref.includes(term), 'permission category missing: ' + term);
for (const term of ['no new approval path', 'Owner confirmation is required at every level', 'Development objectives keep the full `SKILL.md` procedure unchanged', 'Keep the existing gates without change', 'A candidate answer', 'Discovered candidates']) {
  assert.ok(ref.includes(term), 'contract wording missing: ' + term);
}
for (const term of ['Writer', 'Independent Reviewer', 'fixed HEAD', 'CI must pass', 'Merge/Deploy gates']) {
  assert.ok(ref.includes(term), 'development gate wording missing: ' + term);
}
assert.ok(ref.includes('UNKNOWN') && ref.includes('NOT_RUN'), 'unverified markers missing');

// 4) 배포·노출 경로: 발견된 Skill 디렉터리(통째로 링크되는 원본) 안에 references 파일이 있어야 한다.
const discovery = discoverSkills(root);
assert.equal(discovery.errors.length, 0, 'skill discovery errors: ' + discovery.errors.join('; '));
const found = discovery.skills.find(s => s.name === 'adaptive-goal-closure');
assert.ok(found, 'adaptive-goal-closure not discovered');
assert.ok(fs.existsSync(path.join(found.dir, 'references/general-execution-contract.md')), 'discovered skill dir lacks references file');

// 노출 링크(.agents/skills, .claude/skills)가 있으면 실제 경로로 같은 파일을 가리켜야 한다.
for (const exposure of ['.agents/skills', '.claude/skills']) {
  const link = path.join(root, exposure, 'adaptive-goal-closure');
  if (!fs.existsSync(link)) continue;
  const real = fs.realpathSync(link);
  assert.equal(real, fs.realpathSync(found.dir), exposure + ' link does not point at the discovered source');
  assert.ok(fs.existsSync(path.join(link, 'references/general-execution-contract.md')), exposure + ' exposure lacks references file');
}

// 5) Lambda 패키지: scripts/deploy/build-package.sh 의 PACKAGE_PATHS 는 skills 전체가 아니라 skill-index.json 만 담는다.
//    따라서 이 references 파일은 원격 Lambda 패키지에 포함되지 않는다. 이 사실을 고정하고, 바뀌면 이 테스트를 함께 고친다.
const buildScript = read('scripts/deploy/build-package.sh');
const packagePaths = buildScript.slice(buildScript.indexOf('PACKAGE_PATHS=('), buildScript.indexOf(')', buildScript.indexOf('PACKAGE_PATHS=(')));
assert.ok(packagePaths.includes('skills/skill-index.json'), 'build-package PACKAGE_PATHS shape changed; re-check packaging');
assert.ok(!packagePaths.includes('skills/adaptive-goal-closure'), 'Lambda package now includes this skill; verify references are packaged and update this test');

// 6) 음성 자기검증: 포인터 제거 사본은 반드시 실패해야 한다.
const withoutPointer = skill.replace('references/general-execution-contract.md', 'REMOVED');
assert.ok(!withoutPointer.includes('references/general-execution-contract.md'), 'negative fixture not built');
assert.throws(() => {
  assert.ok(withoutPointer.includes('references/general-execution-contract.md'), 'SKILL.md does not link the reference');
}, /does not link/);

console.log('test-f4-general-contract: OK (static contract checks; Runtime application NOT_RUN)');
