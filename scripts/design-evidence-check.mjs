#!/usr/bin/env node
// RPL-444: 디자인 검수 기록의 근거 파일·sha256·DS 버전 표기를 확인해 경고 목록을 낸다. 경고 전용이다.
//
//   node scripts/design-evidence-check.mjs <산출물 디렉터리> <기록 파일>
//
// 확인 범위 (근거의 존재·정합성만 본다):
//   (a) 결과 파일 표에 나열된 파일이 존재하는가
//   (b) 기록된 sha256이 실제 파일 해시와 일치하는가
//   (c) PASS 판정마다 근거(파일 경로 또는 명령)가 있는가
//   (d) DS 버전을 "승인 버전"과 "원격 최신"으로 구분해 적었는가
//   (e) "제품 적용 기록" 표에 빠진 항목, 정해지지 않은 상태값, 증거 없는 "병합됨"·"적용 확인됨"이 있는가
//       표가 없는데 "디자인 상태: 디자인 승인 완료" 줄이 있는가 (이 표기 하나만 본다. 다른 문장에서 승인 여부를 추측하지 않는다)
// 디자인 품질 판단이나 독립 검수 PASS를 대체하지 않는다. 항상 exit 0이며 차단 옵션은 없다.
//
// 기록 파일 형식 (skills/design/references/verdict-format.md, evidence.md 기준):
//   결과 파일 표:  | 경로 | sha256 |          경로는 산출물 디렉터리 기준 상대 경로
//   판정 표:       | 항목 ID | 규칙 경로 | 등급 | 검증 방법 | 근거 | 판정 |
//   근거 블록:     항목 ID: / 상태: / 실행 명령 또는 관찰 방법: / 증거 위치: (줄 단위 "키: 값")
//   DS 버전 줄:    승인 버전: <태그> <전체 SHA 40자>
//                  원격 최신: <전체 SHA 40자>
//   제품 적용 기록: | 적용 대상 | 담당 | 관련 이슈 | 적용 상태 | 검증 증거 |

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA256_RE = /^[a-f0-9]{64}$/i;
const FULL_SHA_RE = /\b[a-f0-9]{40}\b/i;
const CMD_RE = /^(?:node|npm|npx|pnpm|yarn|make|git|bash|sh|vitest|eslint|prettier|tsc|playwright|gh|curl|\.\/)(?:\s|$)/;
const PATH_RE = /(?:[\w.-]+\/)+[\w.-]+|[\w.-]+\.(?:png|jpe?g|webp|gif|svg|md|json|html|log|txt|mjs|js|ts|sh|css|ya?ml)\b/gi;
const EMPTY_VALUES = new Set(['', '-', '없음', '해당 없음', 'n/a']);

const APPLICATION_COLUMNS = ['적용 대상', '담당', '관련 이슈', '적용 상태', '검증 증거'];
const NO_OWNER = '담당 없음';
const APPLICATION_STATES = [NO_OWNER, '대기', '구현 중', '병합됨', '적용 확인됨'];
const DESIGN_APPROVED_RE = /^\s*(?:[-*]\s+)?디자인 상태\s*[:：]\s*디자인 승인 완료\s*(?:\([^)]*\))?\s*$/;

const clean = (s) => String(s ?? '').replace(/`/g, '').trim();
const pathTokens = (t) => [...t.matchAll(PATH_RE)].map((m) => m[0]);
const isCommand = (t) => CMD_RE.test(t);

// 근거 텍스트가 파일 경로 또는 명령을 담고 있는지 (존재 여부는 보지 않는다)
function hasEvidence(text) {
  const t = clean(text);
  if (EMPTY_VALUES.has(t.toLowerCase())) return false;
  return isCommand(t) || pathTokens(t).length > 0;
}

function splitRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

// 마크다운 표를 찾아 헤더·행을 돌려준다. 행에는 원래 줄 번호를 붙인다.
function parseTables(lines) {
  const tables = [];
  for (let i = 0; i < lines.length - 1; i++) {
    const head = lines[i].trim();
    if (!head.startsWith('|')) continue;
    if (!/^\|?\s*:?-{3,}/.test(lines[i + 1].trim())) continue;
    const header = splitRow(head).map((h) => h.toLowerCase());
    const headLine = i + 1;
    const rows = [];
    let j = i + 2;
    for (; j < lines.length && lines[j].trim().startsWith('|'); j++) {
      rows.push({ cells: splitRow(lines[j]), lineNo: j + 1 });
    }
    tables.push({ header, rows, lineNo: headLine });
    i = j - 1;
  }
  return tables;
}

// 근거 블록: "항목 ID: X" 이후 "키: 값" 줄을 모은다. 표 행(|로 시작)은 키로 보지 않는다.
function parseEvidenceBlocks(lines) {
  const blocks = [];
  let current = null;
  const keyRe = /^\s*([^|:：\s][^:：]*?)\s*[:：]\s*(.*)$/;
  lines.forEach((raw, idx) => {
    const idMatch = raw.match(/^\s*항목 ID\s*[:：]\s*(.+)$/);
    if (idMatch) {
      current = { id: clean(idMatch[1]), lineNo: idx + 1, fields: {} };
      blocks.push(current);
      return;
    }
    if (!current) return;
    const kv = raw.match(keyRe);
    if (kv) current.fields[kv[1].trim()] = kv[2].trim();
  });
  return blocks;
}

const plain = (s) => clean(s).replace(/\*\*/g, '').trim();

// 병합 자체를 가리키는 표기(PR·커밋 링크, 번호, SHA)와 날짜를 빼고도 파일 경로나 링크가 남는지 본다. 내용이 맞는지는 보지 않는다.
function hasProductEvidence(text) {
  const rest = text
    .replace(/(?:https?:\/\/)?[\w.-]+\/[\w.-]+\/[\w.-]+\/(?:pull|commit)\/[\w/#-]+/gi, ' ')
    .replace(/[\w.-]+\/[\w.-]+(?:#\d+|@[a-f0-9]{7,40}\b)/gi, ' ')
    .replace(/\d+\/\d+(?:\/\d+)?/g, ' ');
  return /https?:\/\/\S+/i.test(rest) || pathTokens(rest).length > 0;
}

function checkProductApplication({ lines, tables, warn }) {
  const TAG = '제품 적용 기록';
  const inSection = (lineNo) => {
    const heading = lines.slice(0, lineNo).findLast((line) => /^#{1,6}\s/.test(line)) ?? '';
    return heading.replace(/^#+\s*/, '').trim().startsWith(TAG);
  };
  const found = tables.filter((t) => t.header.map(plain).includes('적용 상태') || inSection(t.lineNo));
  if (found.length === 0) {
    if (lines.some((line) => DESIGN_APPROVED_RE.test(plain(line)))) {
      warn(TAG, '디자인 승인 완료인데 "제품 적용 기록" 표가 없음. 디자인 승인은 제품 적용 완료가 아니다. 틀은 references/evidence.md를 따른다');
    }
    return;
  }
  for (const table of found) {
    const header = table.header.map(plain);
    const absent = APPLICATION_COLUMNS.filter((name) => !header.includes(name));
    if (absent.length > 0) warn(TAG, `빠진 항목: ${absent.join(', ')} 칸이 없음 (기록 ${table.lineNo}행)`);
    if (table.rows.length === 0) warn(TAG, `적용 대상이 한 줄도 없음 (기록 ${table.lineNo}행)`);
    for (const { cells, lineNo } of table.rows) {
      const at = `(기록 ${lineNo}행)`;
      const value = Object.fromEntries(APPLICATION_COLUMNS.filter((name) => header.includes(name)).map((name) => [name, plain(cells[header.indexOf(name)])]));
      const state = value['적용 상태'];
      const none = (name) => EMPTY_VALUES.has(value[name].toLowerCase()) || [NO_OWNER, '미정'].includes(value[name]);
      // "없음"이라고 적은 담당·이슈·증거는 빠뜨린 것이 아니다. 상태와 맞는지는 아래에서 본다.
      const blank = Object.keys(value).filter((name) => (name === '적용 대상' ? none(name) : ['', '-'].includes(value[name])));
      if (blank.length > 0) warn(TAG, `빠진 항목: ${blank.join(', ')} ${at}`);
      if (!state || state === '-') continue;
      if (!APPLICATION_STATES.includes(state)) {
        warn(TAG, `정해지지 않은 적용 상태: "${state}". ${APPLICATION_STATES.join(' / ')} 중 하나만 적는다 ${at}`);
        continue;
      }
      const missing = ['담당', '관련 이슈'].filter((name) => name in value && none(name));
      if (state !== NO_OWNER && missing.length > 0) warn(TAG, `${missing.join(', ')} 칸이 비었으면 적용 상태는 "${NO_OWNER}"이어야 함. 지금은 "${state}" ${at}`);
      if (!('검증 증거' in value)) continue;
      const evidence = value['검증 증거'];
      const lacks = [];
      if (state === '병합됨' && !/(?:\/pull\/|#)\d+|\bPR\s*\d+/i.test(evidence)) lacks.push('PR 번호나 링크');
      if (['병합됨', '적용 확인됨'].includes(state) && !FULL_SHA_RE.test(evidence)) lacks.push('병합 SHA(40자)');
      if (state === '적용 확인됨' && !hasProductEvidence(evidence)) lacks.push('실제 제품에서 확인한 증거(파일 경로나 링크)');
      if (lacks.length > 0) warn(TAG, `증거 없는 "${state}": 빠진 증거는 ${lacks.join(', ')} ${at}`);
    }
  }
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function checkDesignEvidence({ artifactDir, recordFile }) {
  const warnings = [];
  const warn = (tag, msg) => warnings.push(`[${tag}] ${msg}`);

  const root = path.resolve(artifactDir);
  const dirOk = fs.existsSync(root) && fs.statSync(root).isDirectory();
  if (!dirOk) warn('산출물 디렉터리', `찾을 수 없음: ${artifactDir} (파일 존재·해시 검사는 건너뜀)`);

  let text;
  try {
    text = fs.readFileSync(recordFile, 'utf8');
  } catch (error) {
    warn('기록 파일', `읽을 수 없음: ${recordFile} (${error.code ?? error.message})`);
    return warnings;
  }
  const lines = text.split(/\r?\n/);
  const tables = parseTables(lines);
  const blocks = parseEvidenceBlocks(lines);

  // (a)(b) 결과 파일 표
  const resultTables = tables.filter((t) => t.header.includes('경로') && t.header.includes('sha256'));
  const verdictTables = tables.filter((t) => t.header.includes('항목 id') && t.header.includes('판정'));
  if (resultTables.length === 0 && verdictTables.length === 0) {
    warn('기록 형식', '결과 파일 표(경로·sha256)와 판정 표를 찾지 못함. 형식은 references/verdict-format.md를 따른다');
  }
  for (const table of resultTables) {
    const pi = table.header.indexOf('경로');
    const hi = table.header.indexOf('sha256');
    for (const { cells, lineNo } of table.rows) {
      const rel = clean(cells[pi]);
      if (!rel) continue;
      const target = path.resolve(root, rel);
      if (path.isAbsolute(rel) || !isInside(root, target)) {
        warn('경로 밖', `산출물 디렉터리 밖을 가리킴: ${rel} (기록 ${lineNo}행)`);
        continue;
      }
      if (!dirOk) continue;
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        warn('파일 없음', `결과 파일이 없음: ${rel} (기록 ${lineNo}행)`);
        continue;
      }
      const recorded = clean(cells[hi]);
      if (!SHA256_RE.test(recorded)) {
        warn('해시 누락', `sha256 칸이 없거나 형식이 틀림: ${rel} (기록 ${lineNo}행)`);
        continue;
      }
      const actual = sha256File(target);
      if (actual.toLowerCase() !== recorded.toLowerCase()) {
        warn('해시 불일치', `${rel}: 기록 ${recorded.slice(0, 12)}…, 실제 ${actual.slice(0, 12)}…. 파일이 바뀌었으면 이전 검사 결과를 옮기지 말고 다시 확인`);
      }
    }
  }

  // 근거 경로 존재 확인 (명령이 아닌 근거 텍스트의 파일 경로만, 산출물 디렉터리 기준)
  const checkEvidencePaths = (id, text) => {
    const t = clean(text);
    if (!dirOk || !t || isCommand(t)) return;
    for (const token of pathTokens(t)) {
      const target = path.resolve(root, token);
      if (!isInside(root, target) || !fs.existsSync(target)) {
        warn('근거 경로 없음', `항목 ${id}: ${token} (산출물 디렉터리 기준 확인. 저장소 밖 근거면 확인 후 무시)`);
      }
    }
  };

  // (c) PASS 판정 행마다 근거 확인
  const blockEvidence = (block) =>
    [block.fields['실행 명령 또는 관찰 방법'], block.fields['증거 위치']].some((v) => hasEvidence(v));
  const blocksById = new Map(blocks.map((b) => [b.id, b]));
  const passWithEvidence = new Set();
  for (const table of verdictTables) {
    const ii = table.header.indexOf('항목 id');
    const vi = table.header.indexOf('판정');
    const ei = table.header.indexOf('근거');
    for (const { cells, lineNo } of table.rows) {
      const id = clean(cells[ii]);
      const verdict = clean(cells[vi]);
      if (!/^PASS(?![A-Za-z])/.test(verdict)) continue;
      const evidenceText = ei >= 0 ? cells[ei] : '';
      const block = blocksById.get(id);
      if (hasEvidence(evidenceText) || (block && block.fields['상태'] && /^PASS/.test(block.fields['상태']) && blockEvidence(block))) {
        passWithEvidence.add(id);
        checkEvidencePaths(id, evidenceText);
      } else {
        warn('근거 없는 PASS', `항목 ${id}: PASS인데 근거(파일 경로 또는 명령)가 없음 (기록 ${lineNo}행)`);
      }
    }
  }
  for (const block of blocks) {
    if (!/^PASS/.test(block.fields['상태'] ?? '')) continue;
    if (passWithEvidence.has(block.id)) {
      checkEvidencePaths(block.id, block.fields['증거 위치']);
      continue;
    }
    if (!blockEvidence(block)) {
      warn('근거 없는 PASS', `항목 ${block.id}: 근거 블록 상태가 PASS인데 실행 명령·증거 위치가 없음 (기록 ${block.lineNo}행)`);
    }
  }

  // (d) DS 버전: 승인 버전과 원격 최신을 구분해 적었는지
  const approved = text.match(/승인 버전\s*[:：]\s*(.*)/);
  const latest = text.match(/원격 최신\s*[:：]\s*(.*)/);
  if (!approved || !latest) {
    warn('DS 버전', "'승인 버전'(제품 docs 결정 기록의 태그+전체 SHA)과 '원격 최신'(git ls-remote 결과)을 둘 다 적어야 함. 한쪽만 적으면 자동 승격으로 오인될 수 있음");
  } else {
    if (!FULL_SHA_RE.test(approved[1])) warn('DS 버전', "'승인 버전' 줄에 태그와 전체 SHA(40자)가 없음");
    if (!FULL_SHA_RE.test(latest[1])) warn('DS 버전', "'원격 최신' 줄에 전체 SHA(40자)가 없음");
  }

  // (e) 디자인 승인과 제품 적용을 구분해 적었는지
  checkProductApplication({ lines, tables, warn });

  return warnings;
}

function main(argv) {
  const positional = argv.filter((a) => !a.startsWith('--'));
  const ignored = argv.filter((a) => a.startsWith('--'));
  const notices = ignored.map((o) => `[옵션] ${o}는 지원하지 않아 무시함 (이 검사에는 차단 옵션이 없다)`);
  if (positional.length < 2) {
    notices.push('[사용법] node scripts/design-evidence-check.mjs <산출물 디렉터리> <기록 파일>');
  }
  const warnings = positional.length >= 2
    ? checkDesignEvidence({ artifactDir: positional[0], recordFile: positional[1] })
    : [];
  const all = [...notices, ...warnings];
  console.log('디자인 근거 확인 (경고 전용 · 독립 검수 PASS를 대체하지 않음)');
  for (const w of all) console.log(`- ${w}`);
  console.log(`경고 ${all.length}건 (차단하지 않음)`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
