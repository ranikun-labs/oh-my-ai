#!/usr/bin/env node
// RPL-482: Main 세션 JSONL에서 Main(사이드체인 제외) 도구 호출 구성을 집계한다.
// 출력은 분류명과 건수만 낸다. 명령 원문·인자·파일 내용은 출력하지 않는다.
// 사용: node scripts/main-tool-usage.mjs <session.jsonl> [--since <ISO>] [--json]
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const BASH_CATEGORIES = ['git', 'gh', 'node', 'env', 'grep', 'sed', 'cat', 'ls', 'bash', 'date', 'diff', 'tail', 'head'];
export const OTHER = '기타';
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const CHAIN_SEPARATOR = /&&|;/;

const basename = token => token.split('/').pop();

// 단순 명령 하나(토큰 배열)의 실제 프로그램 이름을 고른다.
// `VAR=val` 접두어는 건너뛰고, `env [옵션] [VAR=val] <prog>`는 <prog>로 본다. `env`만 남으면 env로 분류한다.
function firstProgram(tokens) {
  let i = 0;
  while (i < tokens.length && ASSIGNMENT.test(tokens[i])) i++;
  if (i >= tokens.length) return OTHER;
  let prog = basename(tokens[i]);
  if (prog === 'env') {
    let j = i + 1;
    while (j < tokens.length) {
      const t = tokens[j];
      if (t === '-C' || t === '-u' || t === '-S') { j += 2; continue; }
      if (t.startsWith('-') || ASSIGNMENT.test(t)) { j++; continue; }
      break;
    }
    if (j >= tokens.length) return 'env';
    prog = basename(tokens[j]);
  }
  return BASH_CATEGORIES.includes(prog) ? prog : OTHER;
}

// Bash command 문자열을 분류명 하나로 바꾼다.
// `cd <dir> && <cmd>` 또는 `cd <dir>; <cmd>`는 cd가 아니라 뒤 명령으로 분류한다(RPL-482 Main 추가 지시).
// cd만 있고 뒤 명령이 없으면 기타다.
export function classifyBashCommand(command) {
  let rest = String(command ?? '').trim();
  for (let guard = 0; guard < 20; guard++) {
    const tokens = rest.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return OTHER;
    if (basename(tokens[0]) !== 'cd') return firstProgram(tokens);
    const sep = rest.match(CHAIN_SEPARATOR);
    if (!sep) return OTHER;
    rest = rest.slice(sep.index + sep[0].length).trim();
  }
  return OTHER;
}

const bump = (map, key) => { map[key] = (map[key] ?? 0) + 1; };

export async function analyzeJsonl(file, { since } = {}) {
  const sinceMs = since === undefined ? undefined : Date.parse(since);
  if (since !== undefined && Number.isNaN(sinceMs)) throw new Error('--since 값은 ISO 시각이어야 합니다');
  const out = {
    assistantLines: 0,
    sidechainExcluded: 0,
    beforeSinceExcluded: 0,
    parseErrors: 0,
    uniqueToolUses: 0,
    tools: {},
    bash: {},
    agent: { background: {}, subagentType: {}, model: {} },
  };
  const seen = new Set();
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { out.parseErrors++; continue; }
    if (!rec || typeof rec !== 'object' || rec.type !== 'assistant') continue;
    out.assistantLines++;
    if (rec.isSidechain === true) { out.sidechainExcluded++; continue; }
    if (sinceMs !== undefined) {
      const ts = Date.parse(rec.timestamp);
      if (Number.isNaN(ts) || ts < sinceMs) { out.beforeSinceExcluded++; continue; }
    }
    const content = Array.isArray(rec.message?.content) ? rec.message.content : [];
    for (const item of content) {
      if (!item || item.type !== 'tool_use') continue;
      if (typeof item.id === 'string') {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
      }
      out.uniqueToolUses++;
      const name = typeof item.name === 'string' ? item.name : 'unknown';
      bump(out.tools, name.startsWith('mcp__') ? 'mcp' : name);
      if (name === 'Bash') bump(out.bash, classifyBashCommand(item.input?.command));
      if (name === 'Agent') {
        const bg = item.input?.run_in_background;
        bump(out.agent.background, bg === true ? 'true' : bg === false ? 'false' : 'unset');
        bump(out.agent.subagentType, typeof item.input?.subagent_type === 'string' ? item.input.subagent_type : 'unset');
        bump(out.agent.model, typeof item.input?.model === 'string' ? item.input.model : 'unset');
      }
    }
  }
  return out;
}

const sortedEntries = map => Object.entries(map).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

export function formatText(file, s) {
  const lines = [];
  lines.push(`세션 파일: ${file}`);
  lines.push(`assistant 줄 ${s.assistantLines}, 사이드체인 제외 ${s.sidechainExcluded}, --since 이전 제외 ${s.beforeSinceExcluded}, 잘못된 JSON 줄 ${s.parseErrors}건(건너뜀)`);
  lines.push(`고유 tool_use ${s.uniqueToolUses} (중복 id는 1회 계산)`);
  lines.push('도구별:');
  for (const [k, v] of sortedEntries(s.tools)) lines.push(`  ${k} ${v}`);
  lines.push('Bash 첫 프로그램별:');
  for (const [k, v] of sortedEntries(s.bash)) lines.push(`  ${k} ${v}`);
  lines.push('Agent:');
  lines.push('  run_in_background: ' + sortedEntries(s.agent.background).map(([k, v]) => `${k} ${v}`).join(' / '));
  lines.push('  subagent_type: ' + sortedEntries(s.agent.subagentType).map(([k, v]) => `${k} ${v}`).join(' / '));
  lines.push('  model: ' + sortedEntries(s.agent.model).map(([k, v]) => `${k} ${v}`).join(' / '));
  return lines.join('\n');
}

export function parseArgs(argv) {
  const args = { file: undefined, since: undefined, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--since') {
      if (argv[i + 1] === undefined) throw new Error('--since 뒤에 ISO 시각이 필요합니다');
      args.since = argv[++i];
    } else if (a.startsWith('--')) throw new Error(`알 수 없는 옵션: ${a}`);
    else if (args.file === undefined) args.file = a;
    else throw new Error('세션 파일 경로는 1개만 받습니다');
  }
  if (args.file === undefined) throw new Error('사용법: node scripts/main-tool-usage.mjs <session.jsonl> [--since <ISO>] [--json]');
  return args;
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (err) { console.error(err.message); process.exit(2); }
  try {
    const summary = await analyzeJsonl(args.file, { since: args.since });
    console.log(args.json ? JSON.stringify(summary, null, 2) : formatText(args.file, summary));
  } catch (err) {
    console.error(`집계 실패: ${err.code ?? err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  await main();
}
