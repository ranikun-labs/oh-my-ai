#!/usr/bin/env node
// RPL-115: Claude Code 실행 기록에서 절차의 필수 단계를 실제로 했는지 확인한다. 판정과 한계는 lib/agent-run-record.mjs 머리말 참고.
// 사용: node scripts/agent-run-record.mjs --procedure <절차.json> --transcript <기록.jsonl> [--claims <자기보고.json>]
// 종료 코드: 0 complete, 1 incomplete(금지 도구 위반 포함), 2 unverifiable·입력 오류
// 출력과 오류에 명령어·파일 내용·경로를 싣지 않는다.
import fs from 'node:fs';
import { RunRecordInputError, exitCodeFor, judgeRun, readClaudeTranscript } from './lib/agent-run-record.mjs';

const USAGE = '사용법: node scripts/agent-run-record.mjs --procedure <절차.json> --transcript <기록.jsonl> [--claims <자기보고.json>]';
const OPTIONS = ['--procedure', '--transcript', '--claims'];
const fail = message => { throw new RunRecordInputError(message); };

function parseArgs(argv) {
  const files = {};
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (!OPTIONS.includes(argv[i]) || files[argv[i]] !== undefined || !value || value.startsWith('--')) fail(USAGE);
    files[argv[i]] = value;
  }
  if (!files['--procedure'] || !files['--transcript']) fail(USAGE);
  return files;
}

// fs 오류에는 경로가, JSON 오류에는 내용 일부가 들어 있어 원문을 전하지 않는다.
function readText(file, label) {
  let bytes;
  try { bytes = fs.readFileSync(file); } catch (error) { fail(`${label} 파일을 읽지 못했습니다 (${error.code ?? 'UNKNOWN'})`); }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return fail(`${label} 파일이 UTF-8이 아닙니다`); }
}

function readJson(file, label) {
  const text = readText(file, label);
  try { return JSON.parse(text); } catch { return fail(`${label} 파일이 올바른 JSON이 아닙니다`); }
}

try {
  const files = parseArgs(process.argv.slice(2));
  const procedure = readJson(files['--procedure'], '절차');
  const claims = files['--claims'] ? readJson(files['--claims'], '자기 보고') : undefined;
  const { events, issues } = readClaudeTranscript(readText(files['--transcript'], '기록'));
  const result = judgeRun({ events, procedure, claims, recordIssues: issues });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = exitCodeFor(result);
} catch (error) {
  // 예상 못 한 오류도 1(incomplete)이 아니라 2로 끝낸다.
  console.error(error instanceof RunRecordInputError ? error.message : '판정하지 못했습니다 (내부 오류)');
  process.exitCode = 2;
}
