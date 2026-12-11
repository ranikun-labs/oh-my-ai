#!/usr/bin/env node
// RPL-444: scripts/design-evidence-check.mjs 픽스처 테스트.
// 픽스처: 정상 / 파일 없음 / 해시 불일치 / 근거 없는 PASS / DS 버전 구분 누락.
// 정상 픽스처는 경고 0건, 나머지는 해당 경고가 나와야 한다. 모든 파일은 임시 디렉터리에만 쓴다.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDesignEvidence } from './design-evidence-check.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'scripts', 'design-evidence-check.mjs');
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'design-evidence-')));

const APPROVED = `승인 버전: v1.4.0 ${'a'.repeat(40)}`;
const LATEST = `원격 최신: ${'b'.repeat(40)}`;
const PNG = 'CAPTURE-FIXTURE-BYTES-390';

function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// 산출물 디렉터리 + 기록 파일을 만든다. files: { 상대경로: 내용 }
function makeCase(name, { files = {}, record }) {
  const dir = path.join(work, name);
  const artifact = path.join(dir, 'artifact');
  fs.mkdirSync(artifact, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(artifact, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const recordFile = path.join(dir, 'verdict-record.md');
  fs.writeFileSync(recordFile, record(sha(PNG)));
  return { artifactDir: artifact, recordFile };
}

const CAPTURE = 'captures/carelog/journey-390/20-final.png';

const resultTable = (hash, extra = '') =>
  `## 결과 파일\n| 경로 | sha256 |\n|---|---|\n| ${CAPTURE} | ${hash} |\n${extra}`;

const verdictTable = (rows) =>
  `## 판정\n| 항목 ID | 규칙 경로 | 등급 | 검증 방법 | 근거 | 판정 |\n|---|---|---|---|---|---|\n${rows}`;

const evidenceBlock = `## 근거
항목 ID: D3
방법: 수동
실행 명령 또는 관찰 방법: 렌더 화면 대조
대상: carelog 빈 화면, 390, Light
수치: 해당 없음 / 분모: 해당 없음 / 환경: 390px, 2x, Chrome
결과 원문: 장식 블록 1개, 업무 화면 아님
증거 위치: ${CAPTURE}
상태: PASS
`;

const dsLines = `## design-system 버전\n- ${APPROVED}\n- ${LATEST}\n`;

const passRowWithEvidence = `| D3 | \`docs/rules/decoration.md\` §1 | 필수 | 수동 | ${CAPTURE} 관찰 | PASS |\n`;

const cases = {
  정상: {
    files: { [CAPTURE]: PNG },
    record: (hash) =>
      `# 검수 기록\n\n${resultTable(hash)}\n${verdictTable(
        passRowWithEvidence +
          '| 장식 오인 점검 | `references/graphic.md` 판단 순서 5 | 정본 등급 그대로 | 수동 관찰 | NOT_RUN(브라우저 없음) | NOT_RUN |\n',
      )}\n${evidenceBlock}\n${dsLines}`,
  },
  파일없음: {
    files: {},
    record: (hash) =>
      `# 검수 기록\n\n${resultTable(hash)}\n${verdictTable(
        '| D3 | `docs/rules/decoration.md` §1 | 필수 | 수동 | docs/review/F3-09-carelog-delta.md 작성 완료 | PASS |\n',
      )}\n${dsLines}`,
  },
  해시불일치: {
    files: { [CAPTURE]: 'CAPTURE-FIXTURE-EDITED-AFTER-RECORD' },
    record: (hash) =>
      `# 검수 기록\n\n${resultTable(hash)}\n${verdictTable(passRowWithEvidence)}\n${evidenceBlock}\n${dsLines}`,
  },
  근거없는PASS: {
    files: { [CAPTURE]: PNG },
    record: (hash) =>
      `# 검수 기록\n\n${resultTable(hash)}\n${verdictTable(
        '| D3 | `docs/rules/decoration.md` §1 | 필수 | 수동 | - | PASS |\n',
      )}\n${dsLines}`,
  },
  DS버전구분누락: {
    files: { [CAPTURE]: PNG },
    record: (hash) =>
      `# 검수 기록\n\n${resultTable(hash)}\n${verdictTable(passRowWithEvidence)}\n${evidenceBlock}\n- 버전: ${APPROVED}\n`,
  },
};

const made = Object.fromEntries(
  Object.entries(cases).map(([name, spec]) => [name, makeCase(name, spec)]),
);

const tagsOf = (warnings) => warnings.map((w) => w.match(/^\[([^\]]+)\]/)?.[1]);

try {
  // 1) 정상: 경고 0건
  const ok = checkDesignEvidence(made.정상);
  assert.deepEqual(ok, [], `정상 픽스처는 경고 0건이어야 함: ${ok.join(' | ')}`);

  // 2) 파일 없음: 결과 파일 누락 + 근거 경로(fixture-04 형태) 누락
  const missing = checkDesignEvidence(made.파일없음);
  assert.ok(tagsOf(missing).includes('파일 없음'), `파일 없음 경고 누락: ${missing.join(' | ')}`);
  assert.ok(tagsOf(missing).includes('근거 경로 없음'), `근거 경로 없음 경고 누락: ${missing.join(' | ')}`);

  // 3) 해시 불일치
  const mismatch = checkDesignEvidence(made.해시불일치);
  assert.ok(tagsOf(mismatch).includes('해시 불일치'), `해시 불일치 경고 누락: ${mismatch.join(' | ')}`);

  // 4) 근거 없는 PASS
  const noEvidence = checkDesignEvidence(made.근거없는PASS);
  assert.ok(tagsOf(noEvidence).includes('근거 없는 PASS'), `근거 없는 PASS 경고 누락: ${noEvidence.join(' | ')}`);

  // 5) DS 버전 구분 누락
  const ds = checkDesignEvidence(made.DS버전구분누락);
  assert.ok(tagsOf(ds).includes('DS 버전'), `DS 버전 경고 누락: ${ds.join(' | ')}`);

  // CLI: 경고가 있어도 exit 0, --strict 같은 차단 옵션은 없고 무시된다
  for (const name of Object.keys(made)) {
    const { artifactDir, recordFile } = made[name];
    const r = spawnSync(process.execPath, [cli, artifactDir, recordFile, '--strict'], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${name}: CLI exit은 0이어야 함 (status ${r.status}, stderr ${r.stderr})`);
    assert.match(r.stdout, /경고 \d+건/, `${name}: 요약 줄 누락`);
    assert.match(r.stdout, /--strict는 지원하지 않아 무시함/, `${name}: 차단 옵션 무시 안내 누락`);
  }
  const clean = spawnSync(process.execPath, [cli, made.정상.artifactDir, made.정상.recordFile], { encoding: 'utf8' });
  assert.match(clean.stdout, /경고 0건/, '정상 픽스처 CLI 출력은 경고 0건');

  console.log('PASS test-design-evidence-check.mjs (5 fixtures)');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
