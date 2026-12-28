// 외부 원문 보관(external-sources/design, 정책 v1.5)의 무결성과 비노출을 확인한다.
// 확인: manifest.json(schema_version, field, sources[], ours[])과 실제 파일의 1:1 대응, sha256 일치,
// 경로 규칙(<출처>/<원래 경로>, .claude·.agents·.codex 점 제거), 라이선스·고지 파일 존재(Impeccable NOTICE 포함),
// 충돌 기록(conflicts)이 가리키는 ours 파일의 존재와 등록, 보류 출처는 원문 0개,
// 실행 가능한 지침·훅·실행 파일 없음, 탐색 폴더(skills/, .claude/skills/, .agents/skills/)에
// 링크나 보관 원문과 같은 bytes의 복사본이 없는지,
// 그리고 위 위반이 임시 사본에서 실패로 잡히는지.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIELD = 'design';
const BASE = `external-sources/${FIELD}`;
const DISCOVERY_DIRS = ['skills', '.claude/skills', '.agents/skills'];
// 보류한 원문 9개(원래 경로). 이 목록은 deferred.md 행과 manifest excluded에 함께 있어야 한다.
const DEFERRED = [
  'impeccable/skill/reference/harden.md',
  'impeccable/skill/agents/impeccable-finish-reviewer.md',
  'unslop/skills/unslop/references/signs.md',
  'make-interfaces-feel-better/skills/make-interfaces-feel-better/SKILL.md',
  'make-interfaces-feel-better/skills/make-interfaces-feel-better/animations.md',
  'make-interfaces-feel-better/skills/make-interfaces-feel-better/interactions.md',
  'emil-skills/skills/break-ui/SKILL.md',
  'emil-skills/skills/break-ui/CATALOG.md',
  'ui-ux-pro-max-skill/.claude/skills/ui-ux-pro-max/references/quick-reference.md',
];
const REQUIRED_NOTICE = { impeccable: 'NOTICE.md' }; // 원문이 NOTICE를 가진 출처는 그 파일을 필수로 둔다
const ADOPTION_STATES = new Set(['proposed', 'held', 'pinned', 'connected', 'verified', 'retired']);
const ADOPTION_TYPES = new Set(['preserved-skill', 'knowledge-reference', 'code-library', 'cli-tool', 'agent-workflow', 'external-service']);
const EXCLUDED_KINDS = new Set(['referenced', 'excluded-group']);
const SOURCE_FIELDS = ['source_id', 'upstream_url', 'source_revision', 'retrieved_at', 'reviewed_at', 'license', 'license_files', 'attribution', 'capabilities', 'adoption_type', 'adoption_state', 'scope', 'excluded', 'files', 'integration', 'conflicts'];
const BANNED_NAMES = new Set(['CLAUDE.md', 'AGENTS.md', '.gitattributes', 'hooks.json', 'settings.json']);
const BANNED_EXT = /\.(sh|bash|js|cjs|mjs|py|ts|rb|pl|exe)$/i;
const DOT_SEGMENTS = new Set(['.claude', '.agents', '.codex']);

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
// 자식 git이 상속 환경(GIT_DIR, GIT_INDEX_FILE 등)을 받으면 임시 저장소가 아니라 다른 저장소를 건드린다. GIT_* 변수를 뺀다.
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = join(dir, e.name);
  return e.isDirectory() ? walk(p) : [p];
});
// 원래 경로를 저장 경로로 바꾼다. 점 세그먼트는 앞 점만 뺀다.
const storedRel = (upstream) => upstream.split('/').map((s) => (DOT_SEGMENTS.has(s) ? s.slice(1) : s)).join('/');

// 임시 git 저장소에서 공백 검사를 돌려, 우리 파일의 줄 끝 공백은 잡히고 원문 예외는 통과하는지 확인한다.
function checkWhitespaceProbe(repo) {
  const errors = [];
  const tmpRepo = mkdtempSync(join(tmpdir(), 'ext-ws-'));
  try {
    const run = (args) => execFileSync('git', args, { cwd: tmpRepo, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    run(['init', '-q']);
    mkdirSync(join(tmpRepo, 'external-sources/design/impeccable/skill/reference'), { recursive: true });
    cpSync(join(repo, 'external-sources/.gitattributes'), join(tmpRepo, 'external-sources/.gitattributes'));
    writeFileSync(join(tmpRepo, 'external-sources/design/conflicts.md'), '우리 기록 \n');
    mkdirSync(join(tmpRepo, 'external-sources/design/unslop'), { recursive: true });
    writeFileSync(join(tmpRepo, 'external-sources/design/unslop/LICENSE'), 'license \n');
    writeFileSync(join(tmpRepo, 'external-sources/design/impeccable/skill/reference/polish.md'), '원문 \n');
    run(['add', '-A']);
    const ours = spawnSync('git', ['diff', '--cached', '--check'], { cwd: tmpRepo, env: childEnv }).stdout.toString();
    if (!ours.includes('conflicts.md')) errors.push('공백 검사가 우리 파일의 줄 끝 공백을 잡지 못했다');
    if (!ours.includes('polish.md')) errors.push('예외 목록 밖의 원문(polish.md)은 공백 검사가 그대로 잡아야 한다');
    if (ours.includes('unslop/LICENSE')) errors.push('예외 목록의 원문 LICENSE는 공백 검사에서 빠져야 한다');
  } catch (e) {
    errors.push(`공백 검사 probe 실패: ${e.message}`);
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
  return errors;
}

// 실패 목록을 돌려준다. 비어 있으면 통과다.
export function checkRoot(repo) {
  const errors = [];
  const gitattr = join(repo, 'external-sources/.gitattributes');
  const attrLines = existsSync(gitattr) ? readFileSync(gitattr, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) : [];
  if (attrLines[0] !== '* -text') errors.push('external-sources/.gitattributes 첫 규칙이 "* -text"가 아니다');
  const manifestPath = join(repo, BASE, 'manifest.json');
  if (!existsSync(manifestPath)) return [...errors, 'manifest.json이 없다'];
  let m;
  try { m = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch (e) { return [...errors, `manifest.json을 읽을 수 없다: ${e.message}`]; }
  // 공백 검사 예외는 원문 경로에만 허용한다. 우리 파일에는 허용하지 않는다.
  const originalPaths = new Set();
  for (const src of m.sources ?? []) for (const f of src.files ?? []) originalPaths.add(f.path.replace('external-sources/', ''));
  for (const l of attrLines.slice(1)) {
    const [path, attr] = l.split(/\s+/);
    if (attr !== '-whitespace') errors.push(`external-sources/.gitattributes 규칙이 허용되지 않는다: ${l}`);
    else if (!originalPaths.has(path)) errors.push(`공백 검사 예외가 원문 경로가 아니다: ${path}`);
    else if (/(manifest\.json|conflicts\.md)$/.test(path)) errors.push(`우리 파일에 공백 검사 예외를 줬다: ${path}`);
  }
  errors.push(...checkWhitespaceProbe(repo));
  if (m.schema_version !== 1) errors.push('schema_version이 1이 아니다');
  if (m.field !== FIELD) errors.push(`field가 ${FIELD}가 아니다`);
  if (!Array.isArray(m.sources)) return [...errors, 'sources가 배열이 아니다'];
  if (!Array.isArray(m.ours)) errors.push('ours가 배열이 아니다');

  // 보류 기록(deferred.md): 9개 행이 정확히 있고, 각 행에 sha256이 있으며, manifest excluded에 기록돼 있어야 한다.
  const deferredPath = `${BASE}/deferred.md`;
  const deferredSha = new Map();
  const deferredRow = new Map();
  if (!(m.ours ?? []).some((o) => o.path === deferredPath)) errors.push('deferred.md가 ours에 등록되지 않았다');
  if (!existsSync(join(repo, deferredPath))) errors.push('보류 기록 파일 없음: deferred.md');
  else {
    const rows = readFileSync(join(repo, deferredPath), 'utf8').split('\n').filter((l) => /^\| `[^`]+` \|/.test(l));
    for (const r of rows) {
      const cells = r.split('|').map((c) => c.trim());
      const key = cells[1].replace(/`/g, '');
      if (!/^[0-9a-f]{64}$/.test(cells[4] ?? '')) errors.push(`보류 기록에 전체 sha256이 없다: ${key}`);
      deferredSha.set(key, cells[4]);
      deferredRow.set(key, { url: cells[2], rev: cells[3], sha: cells[4] });
    }
    for (const k of DEFERRED) if (!deferredSha.has(k)) errors.push(`보류 기록에 빠짐: ${k}`);
    for (const k of deferredSha.keys()) if (!DEFERRED.includes(k)) errors.push(`보류 기록에 목록 밖 항목: ${k}`);
    if (rows.length !== 9) errors.push(`보류 기록 행 수가 9가 아니다(${rows.length})`);
  }

  // 보류 기록의 고정 버전·URL·sha256을 manifest 기록과 대조한다. 형식만 보면 값이 틀려도 통과하므로 값까지 맞춰 본다.
  for (const [key, row] of deferredRow) {
    const sid = key.split('/')[0];
    const up = key.slice(key.indexOf('/') + 1);
    const src = m.sources.find((s) => s.source_id === sid);
    if (!src) { errors.push(`보류 기록의 출처가 manifest에 없다: ${key}`); continue; }
    if (!/^[0-9a-f]{40}$/.test(row.rev) || row.rev !== src.source_revision) errors.push(`보류 기록 고정 버전이 manifest source_revision과 다르다: ${key}`);
    if (!row.url.includes(`/${src.source_revision}/`)) errors.push(`보류 기록 URL에 고정 버전이 없다: ${key}`);
    if (/\/(main|master|HEAD)\//.test(row.url)) errors.push(`보류 기록 URL이 움직이는 가지를 가리킨다: ${key}`);
    const x = (src.excluded ?? []).find((e) => e.path === up && /deferred\.md/.test(e.reason ?? ''));
    if (x && !x.sha256) errors.push(`manifest 제외 기록에 sha256이 없다: ${key}`);
    if (x && x.sha256 && x.sha256 !== row.sha) errors.push(`보류 기록 sha256이 manifest와 다르다: ${key}`);
  }

  // deslop-ui: 허가 표시가 없는 옛 버전(cf18a312)은 보관 목록에 다시 들어올 수 없다.
  const deslop = m.sources.find((s) => s.source_id === 'deslop-ui');
  if (deslop && (deslop.license !== 'MIT' || String(deslop.source_revision).startsWith('cf18a312'))) errors.push('deslop-ui: 허가 표시가 없는 옛 버전(cf18a312)은 보관하지 않는다');

  // 우리 기록 파일(ours)은 존재해야 하고 여기 등록돼야 한다.
  const oursPaths = new Set();
  for (const o of m.ours ?? []) {
    if (!o.path || !o.purpose) errors.push('ours 항목에 path 또는 purpose가 없다');
    if (!existsSync(join(repo, o.path ?? ''))) errors.push(`충돌 기록 파일 없음(ours): ${o.path}`);
    oursPaths.add(o.path);
  }

  const listed = new Set(oursPaths);
  const storedSha = new Set();
  const seen = new Set();
  let originals = 0;
  for (const src of m.sources) {
    const id = src.source_id;
    if (seen.has(id)) errors.push(`source_id 중복: ${id}`); seen.add(id);
    for (const k of SOURCE_FIELDS) if (src[k] === undefined) errors.push(`${id}: 필드 ${k} 없음`);
    if (!/^[0-9a-f]{40}$/.test(src.source_revision ?? '')) errors.push(`${id}: source_revision이 전체 40자 SHA가 아니다`);
    if (!ADOPTION_STATES.has(src.adoption_state)) errors.push(`${id}: adoption_state 값이 허용 목록에 없다`);
    if (!ADOPTION_TYPES.has(src.adoption_type)) errors.push(`${id}: adoption_type 값이 허용 목록에 없다`);
    if (!Array.isArray(src.excluded)) errors.push(`${id}: excluded가 배열이 아니다`);
    for (const x of src.excluded ?? []) if (!EXCLUDED_KINDS.has(x.kind)) errors.push(`${id}: excluded kind가 허용 값이 아니다(${x.kind})`);
    if (src.conflicts !== 'none') {
      if (!oursPaths.has(src.conflicts)) errors.push(`${id}: conflicts가 등록된 ours 기록을 가리키지 않는다: ${src.conflicts}`);
    }
    if (src.adoption_state === 'held') {
      if ((src.files ?? []).length || (src.license_files ?? []).length) errors.push(`${id}: held 출처에 원문 파일이 있다`);
      if (src.attribution !== 'none') errors.push(`${id}: held 출처 attribution이 none이 아니다`);
      continue;
    }
    if (src.adoption_state === 'pinned' && src.integration !== 'none') errors.push(`${id}: 연결 전 pinned인데 integration이 none이 아니다`);
    for (const lf of src.license_files ?? []) {
      const entry = (src.files ?? []).find((f) => f.path === lf);
      if (!entry) errors.push(`${id}: license_files 항목이 files에 없다: ${lf}`);
      if (!existsSync(join(repo, lf))) errors.push(`라이선스 파일 없음: ${lf}`);
    }
    if (!(src.license_files ?? []).some((p) => p.endsWith('/LICENSE'))) errors.push(`${id}: LICENSE 항목이 없다`);
    if (REQUIRED_NOTICE[id]) {
      const np = `${BASE}/${id}/${REQUIRED_NOTICE[id]}`;
      if (!(src.files ?? []).some((f) => f.path === np)) errors.push(`${id}: 필수 고지 파일 ${REQUIRED_NOTICE[id]}가 files에 없다`);
      if (!(src.license_files ?? []).includes(np)) errors.push(`${id}: 필수 고지 파일 ${REQUIRED_NOTICE[id]}가 license_files에 없다`);
    }
    const storedUp = new Set((src.files ?? []).map((f) => f.upstream_path));
    for (const x of src.excluded ?? []) if (x.kind === 'referenced' && storedUp.has(x.path)) errors.push(`${id}: referenced 항목이 실제로 보관돼 있다: ${x.path}`);
    for (const f of src.files ?? []) {
      if (f.content_kind !== 'original') errors.push(`content_kind가 original이 아니다: ${f.path}`);
      if (!f.path.startsWith(`${BASE}/${id}/`)) errors.push(`${id}: 저장 경로가 출처 폴더 밖이다: ${f.path}`);
      const expect = `${BASE}/${id}/${storedRel(f.upstream_path)}`;
      if (f.path !== expect) errors.push(`경로 규칙 위반: ${f.path} (기대 ${expect})`);
      if (/(^|\/)\.(claude|agents|codex)(\/|$)/.test(f.path)) errors.push(`점 세그먼트가 남아 있다: ${f.path}`);
      listed.add(f.path);
      const p = join(repo, f.path);
      if (!existsSync(p)) { errors.push(`빠진 파일: ${f.path}`); continue; }
      const sum = sha256(readFileSync(p));
      if (sum !== f.sha256) errors.push(`해시 불일치: ${f.path}`);
      storedSha.add(f.sha256);
      if (!/(^|\/)(LICENSE|NOTICE\.md)$/.test(f.path)) originals++;
    }
  }
  if (originals !== 19) errors.push(`원문 파일 수가 19가 아니다(${originals}): 우리 보관 목록(PR 838 원문 18 + deslop-ui 1)과 맞춰야 한다`);
  for (const src of m.sources) {
    for (const f of src.files ?? []) if (DEFERRED.includes(`${src.source_id}/${f.upstream_path}`)) errors.push(`보류 원문이 다시 들어왔다: ${f.path}`);
    for (const k of DEFERRED) {
      const sid = k.split('/')[0];
      const up = k.slice(k.indexOf('/') + 1);
      if (src.source_id === sid && !(src.excluded ?? []).some((x) => x.path === up && /deferred\.md/.test(x.reason ?? ''))) errors.push(`보류 원문이 제외 기록에 없다: ${k}`);
    }
  }
  for (const sha of deferredSha.values()) if (storedSha.has(sha)) errors.push('보류 원문과 같은 bytes가 보관 목록에 있다');

  const base = join(repo, BASE);
  for (const p of walk(base)) {
    const rel = relative(repo, p).split('\\').join('/');
    const name = p.split('/').pop();
    if (rel === `${BASE}/manifest.json`) continue;
    if (BANNED_NAMES.has(name)) errors.push(`실행·자동 로딩 이름이 남아 있다: ${rel}`);
    if (BANNED_EXT.test(name)) errors.push(`실행 파일로 보이는 이름: ${rel}`);
    if (statSync(p).mode & 0o111) errors.push(`실행 권한이 있다: ${rel}`);
    if (!listed.has(rel)) errors.push(`목록에 없는 파일: ${rel}`);
  }
  for (const f of listed) if (!existsSync(join(repo, f))) errors.push(`목록에만 있는 파일: ${f}`);

  // 탐색 폴더: 링크, 원문 참조, 보관 원문과 같은 bytes의 복사본이 없어야 한다.
  for (const dir of DISCOVERY_DIRS) {
    const d = join(repo, dir);
    if (!existsSync(d)) continue;
    for (const p of walk(d)) {
      const rel = relative(repo, p);
      if (lstatSync(p).isSymbolicLink()) {
        if (readlinkSync(p).includes('external-sources')) errors.push(`탐색 폴더 링크가 원문을 가리킨다: ${rel}`);
        continue;
      }
      if (p.endsWith('/SKILL.md') && readFileSync(p, 'utf8').includes('external-sources')) errors.push(`탐색 폴더 SKILL.md가 원문 경로를 가리킨다: ${rel}`);
      if (storedSha.has(sha256(readFileSync(p)))) errors.push(`탐색 폴더에 보관 원문과 같은 bytes의 복사본이 있다: ${rel}`);
    }
  }
  return errors;
}

// 정상 상태가 통과하는지 확인
const real = checkRoot(ROOT);
let failed = real.length;
for (const e of real) console.error('FAIL', e);

// 위반은 임시 사본에서만 만들고, 각각 기대한 사유로 실패해야 한다.
const tmp = mkdtempSync(join(tmpdir(), 'ext-src-'));
try {
  const firstOriginal = (copy) => join(copy, BASE, 'emil-skills/skills/emil-design-eng/SKILL.md');
  const editManifest = (copy, fn) => { const p = join(copy, BASE, 'manifest.json'); const m = JSON.parse(readFileSync(p, 'utf8')); fn(m); writeFileSync(p, JSON.stringify(m, null, 1)); };
  const cases = [
    ['한 바이트 변경', (c) => { const f = firstOriginal(c); const b = readFileSync(f); b[0] = b[0] ^ 0x01; writeFileSync(f, b); }, '해시 불일치'],
    ['파일 누락', (c) => rmSync(firstOriginal(c)), '빠진 파일'],
    ['목록 밖 파일 추가', (c) => writeFileSync(join(c, BASE, 'extra.md'), 'x\n'), '목록에 없는 파일'],
    ['중첩 지침 파일 추가', (c) => { mkdirSync(join(c, BASE, 'impeccable/skill'), { recursive: true }); writeFileSync(join(c, BASE, 'impeccable/skill/CLAUDE.md'), 'x\n'); }, '실행·자동 로딩'],
    ['탐색 폴더 링크', (c) => { mkdirSync(join(c, 'skills', 'zz-link'), { recursive: true }); writeFileSync(join(c, 'skills', 'zz-link', 'SKILL.md'), '---\nname: zz\n---\nexternal-sources/design/unslop/skills/unslop/SKILL.md\n'); }, '탐색 폴더'],
    ['원문을 탐색 폴더로 복사', (c) => { mkdirSync(join(c, 'skills', 'zz-copy'), { recursive: true }); cpSync(firstOriginal(c), join(c, 'skills', 'zz-copy', 'SKILL.md')); }, '보관 원문과 같은 bytes의 복사본'],
    ['Impeccable NOTICE 제거(목록과 manifest 일관)', (c) => {
      rmSync(join(c, BASE, 'impeccable/NOTICE.md'));
      editManifest(c, (m) => { for (const s of m.sources) if (s.source_id === 'impeccable') { s.files = s.files.filter((f) => !f.path.endsWith('NOTICE.md')); s.license_files = s.license_files.filter((x) => !x.endsWith('NOTICE.md')); } });
    }, 'NOTICE.md'],
    ['보류 기록 행 삭제', (c) => { const f = join(c, BASE, 'deferred.md'); writeFileSync(f, readFileSync(f, 'utf8').split('\n').filter((l) => !l.includes('harden.md')).join('\n')); }, '보류 기록에 빠짐'],
    ['보류 원문을 manifest에 다시 등록', (c) => editManifest(c, (m) => { for (const s of m.sources) if (s.source_id === 'impeccable') s.files.push({ path: `${BASE}/impeccable/skill/reference/harden.md`, upstream_path: 'skill/reference/harden.md', content_kind: 'original', sha256: '0'.repeat(64) }); }), '보류 원문이 다시 들어왔다'],
    ['보류 기록 sha256 한 글자 변경', (c) => { const f = join(c, BASE, 'deferred.md'); const s = readFileSync(f, 'utf8'); const t = s.replace('563b741443912fe55de72d12b80f687b4a1e588ad074d2a22cc63bf99ebeffc9', '563b741443912fe55de72d12b80f687b4a1e588ad074d2a22cc63bf99ebeffd'); if (t === s) throw new Error('대상 없음'); writeFileSync(f, t); }, '보류 기록 sha256이 manifest와 다르다'],
    ['보류 기록 URL을 main으로 변경', (c) => { const f = join(c, BASE, 'deferred.md'); const s = readFileSync(f, 'utf8'); const t = s.replace('/a80f04681feabc9dc5da8b0658a6abe35dc14d3d/skill/reference/harden.md', '/main/skill/reference/harden.md'); if (t === s) throw new Error('대상 없음'); writeFileSync(f, t); }, '보류 기록 URL에 고정 버전이 없다'],
    ['deslop-ui 옛 버전 재등록', (c) => editManifest(c, (m) => { for (const s of m.sources) if (s.source_id === 'deslop-ui') s.source_revision = 'cf18a3126f4f20687a6a667b62dd0fbf161a2667'; }), 'deslop-ui: 허가 표시가 없는 옛 버전'],
    ['충돌 기록 파일 삭제', (c) => rmSync(join(c, BASE, 'conflicts.md')), '충돌 기록 파일 없음(ours)'],
    ['충돌 기록이 ours에 등록되지 않음', (c) => editManifest(c, (m) => { m.ours = []; }), '등록된 ours 기록을 가리키지 않는다'],
    ['conflicts가 등록되지 않은 경로를 가리킴', (c) => editManifest(c, (m) => { for (const s of m.sources) if (s.source_id === 'emil-skills') s.conflicts = 'external-sources/design/none.md'; }), '등록된 ours 기록을 가리키지 않는다'],
  ];
  for (const [i, [label, mutate, want]] of cases.entries()) {
    const copy = join(tmp, `case-${i}`);
    cpSync(join(ROOT, 'external-sources'), join(copy, 'external-sources'), { recursive: true });
    for (const d of DISCOVERY_DIRS) mkdirSync(join(copy, d), { recursive: true });
    try { mutate(copy); } catch (e) { console.error('mutation setup failed', label, e.message); failed++; continue; }
    const errs = checkRoot(copy);
    const hit = errs.find((e) => e.includes(want));
    if (!hit) { console.error(`FAIL ${label}: 기대 사유(${want})로 실패하지 않았다`, errs[0] ?? '(통과)'); failed++; }
    else console.log(`ok: ${label}은 실패로 잡힘 (${hit})`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failed === 0) console.log('ok: external-sources 원문 19개 해시·경로 규칙·고지·충돌 기록·보류 기록·탐색 폴더 비노출 확인 통과');
process.exitCode = failed === 0 ? 0 : 1;
