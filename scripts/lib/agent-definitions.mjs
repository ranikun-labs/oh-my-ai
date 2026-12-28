// RPL-115: 모든 Agent 정의(.claude/agents/*.md, claude/agents/*.md)에 공통으로 적용하는 정적 검사.
// 새 정의는 등록하지 않아도 폴더에서 자동으로 찾는다.
//
// 범위와 한계
// - 정의 파일의 글자만 본다. 런타임이 도구를 실제로 숨기는지는 확인하지 않는다.
// - YAML 전체를 해석하지 않는다. `키: 한 줄 값`, `[a, b]`, `- 항목` 목록만 받고 그 밖(중첩 객체, 여러 줄 문자열)은 거부한다.
// - "읽기 전용" 판정은 문구 검색이다. 쓰기 Agent의 글에 이 말이 있으면(부정문 제외) 잡히므로 문장을 바꿔 쓴다.
// - Agent별 고유 약속(정확한 도구 목록, 모델)은 각 전용 테스트가 맡는다.
import fs from 'node:fs';
import path from 'node:path';

export const AGENT_DIRS = Object.freeze(['.claude/agents', 'claude/agents']);
// Claude Code 공식 문서의 하위 Agent frontmatter 키. disalowedTools 같은 오타로 제한이 빠지는 것을 막는다.
// 공식 키가 늘면 여기에 더한다.
const KNOWN_KEYS = [
  'name', 'description', 'tools', 'disallowedTools', 'model', 'permissionMode', 'maxTurns', 'autoCompactWindow', 'skills',
  'mcpServers', 'hooks', 'memory', 'background', 'omitClaudeMd', 'effort', 'isolation', 'color', 'initialPrompt', 'experimental',
];
const WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
const READ_ONLY = /read-?only|읽기\s*전용/iu;
const NEGATED_READ_ONLY = /\b(?:not|isn't|never)\s+(?:an?\s+)?read-?only|읽기\s*전용(?:이|은|는)?\s*(?:아니|아닌|아님)/giu;

// 반환: { meta: Map<키, 문자열|문자열[]>, body, errors }
export function parseDefinition(source) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { meta: new Map(), body: source, errors: ['frontmatter가 없거나 닫히지 않았습니다'] };
  const meta = new Map();
  const errors = [];
  let openList = null; // 값이 비어 있어 다음 줄의 `- 항목`을 기다리는 키
  for (const line of match[1].split(/\r?\n/)) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    const item = line.match(/^\s*-\s+(.+)$/);
    if (item && openList !== null) {
      meta.get(openList).push(scalar(item[1], errors, openList));
      continue;
    }
    const pair = line.match(/^([A-Za-z][A-Za-z0-9_-]*):(?:\s+(.*))?$/);
    if (!pair) {
      errors.push('해석할 수 없는 frontmatter 줄이 있습니다(중첩 객체·여러 줄 문자열은 지원하지 않음)');
      openList = null;
      continue;
    }
    const [, key, raw = ''] = pair;
    if (meta.has(key)) errors.push(`중복 키: ${key}`);
    const value = raw.trim();
    openList = value === '' ? key : null;
    if (value === '') meta.set(key, []);
    else if (/^\[.*\]$/.test(value)) meta.set(key, splitList(value.slice(1, -1)).map(v => scalar(v, errors, key)));
    else meta.set(key, scalar(value, errors, key));
  }
  return { meta, body: source.slice(match[0].length), errors };
}

function scalar(raw, errors, key) {
  const value = raw.trim();
  const quoted = value.match(/^(["'])(.*)\1$/);
  if (quoted) return quoted[2];
  // 따옴표 없는 값에 `: `이나 ` #`이 있으면 YAML이 다르게 읽거나 정의 전체를 버린다.
  if (/^[|>]/.test(value) || /:\s|:$|\s#/.test(value)) errors.push(`${key}: 따옴표가 필요한 값입니다`);
  return value;
}

// 괄호 안의 쉼표(`Agent(a, b)`)는 나누지 않는다.
function splitList(text) {
  return text.split(/,(?![^(]*\))/).map(v => v.trim()).filter(Boolean);
}

const toList = value => (Array.isArray(value) ? value : splitList(value ?? ''));
const baseName = tool => tool.replace(/\(.*$/s, '').trim();

// 반환: { errors, notices }. errors가 하나라도 있으면 잘못된 정의다.
export function checkDefinition(source, { fileName, skillNames }) {
  const { meta, body, errors } = parseDefinition(source);
  const notices = [];
  if (meta.size === 0) return { errors, notices };

  for (const key of meta.keys()) {
    if (!KNOWN_KEYS.includes(key)) errors.push(`모르는 키: ${key}`);
  }
  const expectedName = path.basename(fileName, '.md');
  if (meta.get('name') !== expectedName) errors.push('name이 파일 이름과 다릅니다');
  const description = meta.get('description');
  if (typeof description !== 'string' || description.trim() === '') errors.push('description이 없습니다');

  const tools = toList(meta.get('tools')).map(baseName);
  if (tools.length === 0) errors.push('tools가 없습니다(생략하면 모든 도구를 물려받습니다)');
  for (const tool of tools) {
    // `mcp__서버`처럼 도구 이름이 없으면 그 서버의 모든 도구를 뜻한다.
    if (tool.includes('*') || /^all$/i.test(tool) || /^mcp__(?:(?!__).)+$/.test(tool)) {
      errors.push(`tools에 전체 허용이 있습니다: ${tool}`);
    }
  }
  const denied = new Set(toList(meta.get('disallowedTools')).map(baseName));
  for (const tool of tools) {
    if (denied.has(tool)) errors.push(`tools와 disallowedTools에 함께 있습니다: ${tool}`);
  }

  const prose = `${typeof description === 'string' ? description : ''}\n${body}`.replace(NEGATED_READ_ONLY, '');
  if (READ_ONLY.test(prose)) {
    for (const tool of WRITE_TOOLS) {
      if (tools.includes(tool)) errors.push(`읽기 전용이라고 선언했는데 쓰기 도구가 있습니다: ${tool}`);
    }
    if (tools.includes('Bash')) notices.push('읽기 전용 Bash 제한은 PreToolUse 가드가 맡습니다. 시험·재현 실행은 할 수 없으니 결과는 CI와 Writer 기록으로 확인하고, 부족하면 UNKNOWN 또는 BLOCKED로 보고합니다');
  }

  if (meta.has('skills')) {
    const skills = toList(meta.get('skills'));
    if (skills.length === 0) errors.push('skills가 비어 있습니다');
    for (const skill of skills) {
      if (!skillNames.has(skill)) errors.push(`없는 Skill입니다: ${skill}`);
    }
  }
  return { errors, notices };
}

// 폴더의 모든 .md를 찾는다. 심볼릭 링크도 포함하며, 깨진 링크는 읽을 때 오류로 드러난다.
export function findDefinitions(root) {
  return AGENT_DIRS.flatMap(dir => {
    const full = path.join(root, dir);
    if (!fs.existsSync(full)) return [];
    return fs.readdirSync(full).filter(name => name.endsWith('.md')).sort().map(name => `${dir}/${name}`);
  });
}
