// RPL-357 2단계: 지식 도구의 순수 판정 코어. 파일시스템·git·프로세스를 import 하지 않는다.
// 입력은 "파일 원천"(source) 인터페이스뿐이다. 로컬 CLI 는 knowledge-local.mjs 가, 서버는 자기 어댑터가 공급한다.
//   source.listMarkdown(): string[]          정본 후보 .md 상대경로(정렬, 제외 디렉터리 거른 뒤)
//   source.readFile(rel): string             읽기. 실패하면 예외(그대로 전파)
//   source.exists(rel): boolean              파일 존재 여부
//   source.isIgnored(rel, report): boolean   .gitignore 대상 여부. 실패는 예외로 던진다(서버 fail-closed).
//                                            report(path|null, message) 로 경고를 남길 수 있다(작업 폴더 원천의 fail-open 경고용).
// 호출 순서 계약: buildManifestFromSource 는 listMarkdown → isIgnored(목록 전체) → readFile(무시되지 않은 후보) 순으로 부른다.
//   즉 무시 판정은 내용을 읽기 전에 끝나고, 무시된 파일은 readFile 을 받지 않는다. 원천은 이 순서를 전제로 구현해도 된다.
// 기능 불변: 같은 입력이면 기존 knowledge.mjs·knowledge-resolve.mjs 와 같은 결과(목록·경고·오류·스냅샷 판정)를 낸다.
// "/" 구분 상대경로의 마지막 조각(path.posix.basename 과 같은 결과, path 모듈 없이).
const baseName = rel => rel.split("/").at(-1);

export const MANIFEST_FILE = "knowledge-manifest.json";
export const TEMPLATE_FILE = "templates/knowledge-frontmatter.md";
export const TYPES = Object.freeze(["spec", "adr", "decision", "history"]);
export const STATUSES = Object.freeze(["draft", "accepted", "superseded", "deprecated"]);
// 기록 칸 폴더 이름 → type. 경로 중 어느 깊이에 있어도 인정한다(기존 관례 우선).
const RECORD_DIRS = Object.freeze({ adr: "adr", decisions: "decision", history: "history" });
// 단일 파일 기록 관례(finance 계열). 폴더가 아니어도 decisions 칸으로 인정한다.
const RECORD_FILES = Object.freeze({ "decision-log.md": "decision" });
// 기존 레포 상태값 → 4종. 여기 없는 값은 경고 + status_raw 보존.
const STATUS_MAP = Object.freeze({
  draft: "draft",
  proposed: "draft",
  candidate: "draft",
  in_review: "draft",
  "in-review": "draft",
  "in review": "draft",
  accepted: "accepted",
  active: "accepted",
  effective: "accepted",
  superseded: "superseded",
  deprecated: "deprecated",
  retired: "deprecated",
});
// 별칭: 앞쪽이 우선. 기존 문서는 수정하지 않고 그대로 읽는다.
const ID_KEYS = ["id", "adr_id", "decision_id", "document_id"];
const STATUS_KEYS = ["status", "document_status", "lifecycle_status"];
const ARTIFACT_TYPE_MAP = Object.freeze({ "architecture-decision": "adr", adr: "adr", decision: "decision" });
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FILENAME_ID = /^([A-Z][A-Z0-9]*-\d+)(?:[-_.].*)?$/;
// ---------- frontmatter ----------

// 최소 YAML 머리말 파서: 최상위 스칼라, [] / [a, b] 인라인 배열, "- item" 블록 배열만 읽는다.
// 중첩 매핑은 무시한다. "- key: value" 항목은 value 를 취한다(finance supersedes 표기 대응).
export function parseFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== "---") return null;
  const end = lines.indexOf("---", 1);
  if (end < 0) return null;
  const data = {};
  let listKey = null;
  for (const raw of lines.slice(1, end)) {
    if (!raw.trim() || raw.trimStart().startsWith("#")) continue;
    const top = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*))?$/.exec(raw);
    if (top) {
      const [, key, rest = ""] = top;
      const value = rest.trim();
      listKey = null;
      if (value === "") {
        data[key] = [];
        listKey = key;
      } else if (value.startsWith("[") && value.endsWith("]")) {
        const inner = value.slice(1, -1).trim();
        data[key] = inner ? inner.split(",").map(v => unquote(v.trim())).filter(Boolean) : [];
      } else {
        data[key] = unquote(value);
      }
      continue;
    }
    const item = /^\s+-\s+(.*)$/.exec(raw);
    if (item && listKey && Array.isArray(data[listKey])) {
      let v = item[1].trim();
      const kv = /^[A-Za-z_][A-Za-z0-9_-]*:\s+(.*)$/.exec(v);
      if (kv) v = kv[1].trim();
      data[listKey].push(unquote(v));
    }
  }
  // 블록 배열도 아니고 값도 없던 키(중첩 매핑 등)는 빈 배열로 남는다. 스칼라가 필요한 칸은 호출부에서 거른다.
  return data;
}

function unquote(v) {
  if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) return v.slice(1, -1);
  return v;
}

function firstScalar(data, keys) {
  for (const k of keys) {
    const v = data?.[k];
    if (typeof v === "string" && v !== "" && v !== "null" && v !== "~") return v;
  }
  return null;
}

function listOf(v) {
  if (Array.isArray(v)) return v.filter(x => x && x !== "null");
  if (typeof v === "string" && v && v !== "null" && v !== "~") return [v];
  return [];
}

// 참조 값의 앞 id 토큰만 쓴다. 예: "ADR-0017 (partial; ...)" → "ADR-0017" (foundation 관례: 부분 대체 주석).
// "없음" 표기 항목(RPL-318): "None; 설명", "해당 없음" 처럼 첫 토큰이 없음 표기면 참조가 아니다.
// 첫 토큰 뒤에는 공백·; , : ( 또는 끝만 올 수 있다. 대시는 항목 전체가 대시일 때만 없음으로 본다(목록 기호 "- ADR-…" 보호).
const NONE_WORD = /^(?:none|n\/a|na|null|없음|해당 없음)(?=$|[\s;,:(（])/i;
const NONE_DASH = /^(?:-+|—|–)$/;
function isNoneItem(x) {
  const s = String(x).trim();
  return NONE_DASH.test(s) || NONE_WORD.test(s);
}

// 관계 값 1개를 ID로 해석한다(ADR-0009 §3.6, RPL-418).
// 지원: "ID", "ID (설명)", "[[ID]]", "\"[[ID]]\"", "[[ID]] (설명)". 반환: { id, note } 또는 { error: 사유 코드 }.
// [[ID|별칭]]·[[ID#제목]] 같은 Obsidian 문법과 ID를 뽑지 못한 값은 error 다. 호출부가 경고로 남긴다.
const WIKILINK = /^\[\[([^[\]]*)\]\](.*)$/;
function parseRef(x) {
  let s = String(x).trim();
  if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s.at(-1) === s[0]) s = s.slice(1, -1).trim();
  const w = WIKILINK.exec(s);
  if (w) {
    const inner = w[1].trim();
    return ID_PATTERN.test(inner) ? { id: inner, note: w[2].trim() } : { error: "unsupported_wikilink" };
  }
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(.*)$/.exec(s);
  return m ? { id: m[1], note: m[2].trim() } : { error: "no_id_token" };
}

// 참조 목록: 없음 항목을 뺀 뒤 ID만 쓴다. 해석하지 못한 항목은 onError(항목, 사유)로 보고하고 목록에서 뺀다.
function refsOf(v, onError) {
  const ids = new Set();
  for (const x of listOf(v)) {
    if (isNoneItem(x)) continue;
    const r = parseRef(x);
    if (r.error) onError?.(String(x).trim(), r.error);
    else ids.add(r.id);
  }
  return [...ids].sort();
}

// 부가 설명 보존 (RPL-318): "ADR-0018 (partial: …)" → { "ADR-0018": "partial: …" }. 설명 없는 항목은 넣지 않는다.
// id 대조는 refsOf 그대로이므로 설명 유무가 계산·대조 결과를 바꾸지 않는다. 키는 정렬해 출력을 결정적으로 만든다.
function notesOf(v) {
  const out = {};
  for (const x of listOf(v)) {
    if (isNoneItem(x)) continue;
    const r = parseRef(x);
    if (r.error) continue;
    let rest = r.note;
    if (rest.startsWith("(") && rest.endsWith(")")) rest = rest.slice(1, -1).trim();
    if (rest && !Object.hasOwn(out, r.id)) out[r.id] = rest;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// 범위 필드 (RPL-318): 문자열은 [문자열], 목록은 목록, 키가 없으면 undefined(필드 생략). 빈 값은 [].
function scopeOf(v) {
  if (v === undefined) return undefined;
  if (Array.isArray(v)) return v.filter(x => x && x !== "null").map(String);
  if (typeof v === "string" && v !== "" && v !== "null" && v !== "~") return [v];
  return [];
}
// ---------- 제목 아래 메타데이터 표 (RPL-306) ----------
// ADR 관례: "# 제목" 아래 "| 항목 | 값 |" 표에 "| status | Accepted |" 식으로 적는다.
// 머리말 값이 있으면 머리말을 우선한다. 같은 별칭 묶음의 값이 머리말에 없을 때만 표 값을 쓴다.

const TABLE_KEY_GROUPS = Object.freeze([
  ID_KEYS,
  STATUS_KEYS,
  ["type"],
  ["artifact_type"],
  ["owner"],
  ["supersedes"],
  ["superseded_by"],
  ["superseded_scope"],
  ["remaining_valid_scope"],
]);
const LIST_KEYS = new Set(["supersedes", "superseded_by"]);
// 표에서 "값 없음"으로 보는 셀. superseded_by 를 "없음"으로 적으면 계산값 []과 대조된다.
const EMPTY_CELL = /^(?:-+|—|–|none|null|없음|n\/a|~)?$/i;
const SEPARATOR_CELL = /^:?-+:?$/;

function hasValue(v) {
  if (typeof v === "string") return v !== "" && v !== "null" && v !== "~";
  if (Array.isArray(v)) return v.some(x => x && x !== "null");
  return false;
}

// 머리말(맨 앞 --- ... ---) 뒤의 줄들. 머리말이 없거나 닫히지 않았으면 전체 줄.
export function bodyAfterFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end >= 0) return lines.slice(end + 1);
  }
  return lines;
}

// 표 셀: 마크다운 링크는 글자만 남기고 강조 기호·백틱은 뺀다.
function cleanCell(s) {
  return s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*]/g, "").trim();
}

// 쉼표 구분 목록. 괄호 안 쉼표는 나누지 않는다("ADR-0001 (partial, 일부)" 한 항목). 항목 값은 refsOf 가 앞 id 토큰만 쓴다.
function splitListCell(s) {
  const inner = s.startsWith("[") && s.endsWith("]") ? s.slice(1, -1) : s;
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of inner) {
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map(x => x.trim()).filter(x => x && !EMPTY_CELL.test(x));
}

// 제목(첫 H1) 뒤, 첫 "## " 제목 또는 "---" 구분선 전까지 본문에서 첫 2열 표를 { 정규화 키: 셀 값 } 으로 돌려준다.
// 헤더 행("항목 | 값")은 별칭과 맞지 않아 자연히 무시되고, 구분 행(---)은 명시적으로 건너뛴다.
function parseMetaTable(text) {
  const lines = bodyAfterFrontmatter(text);
  const h1 = lines.findIndex(l => /^# /.test(l));
  if (h1 < 0) return null;
  for (let i = h1 + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^## /.test(line) || /^\s*---\s*$/.test(line)) return null;
    if (!line.trim().startsWith("|")) continue;
    const block = [];
    while (i < lines.length && lines[i].trim().startsWith("|")) block.push(lines[i++]);
    i -= 1;
    const rows = block.map(l => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(cleanCell));
    if (rows.some(cells => cells.length !== 2)) continue; // 2열이 아닌 표는 메타데이터 표로 보지 않는다.
    const data = Object.create(null);
    for (const [rawKey, value] of rows) {
      if (SEPARATOR_CELL.test(rawKey)) continue;
      const key = rawKey.toLowerCase().replace(/[\s-]+/g, "_");
      if (!(key in data)) data[key] = value;
    }
    return data;
  }
  return null;
}

// 본문 첫머리 "Status: <값>" 줄 (RPL-320). 범위는 표와 같다: H1 다음 ~ 첫 "## " 또는 "---" 전.
// 대소문자 무시 키, 볼드(**Status:** / **Status**:) 허용. 값이 없으면 "" , 줄이 없으면 null.
function parseStatusLine(text) {
  const lines = bodyAfterFrontmatter(text);
  const h1 = lines.findIndex(l => /^# /.test(l));
  if (h1 < 0) return null;
  for (let i = h1 + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^## /.test(line) || /^\s*---\s*$/.test(line)) return null;
    const m = /^\s*\*{0,2}status\*{0,2}\s*:\*{0,2}\s*(.*)$/i.exec(line);
    if (m) return cleanCell(m[1].trim());
  }
  return null;
}

// 상태 셀의 앞부분 상태값. "in-review"·"in review" 같은 두 단어 상태를 살리고, 그 외에는 첫 영문 단어만 쓴다.
// "Accepted — effective 2026-08-26" → "Accepted". 원문은 호출측이 status_raw 로 보존한다.
function leadingStatusWord(cell) {
  const two = /^[A-Za-z_]+[ -][A-Za-z_]+/.exec(cell)?.[0];
  if (two && STATUS_MAP[two.toLowerCase()]) return two;
  return /^[A-Za-z_]+/.exec(cell)?.[0];
}

// 머리말 + 표를 합친 메타데이터. 반환: { data, statusRaw, fromTable(Set) }.
// statusRaw 는 표 상태 셀의 원문(첫 단어 이외 설명 포함). 머리말 상태일 땐 undefined.
// 상태 우선순위: 머리말 > 표 > 본문 Status 줄(RPL-320). 표 행이 있으면 값이 비어 있어도 표가 이긴다.
export function readMeta(text) {
  const fm = parseFrontmatter(text) ?? {};
  const table = parseMetaTable(text) ?? Object.create(null);
  const data = { ...fm };
  const fromTable = new Set();
  let statusRaw;
  for (const group of TABLE_KEY_GROUPS) {
    // 목록형(supersedes·superseded_by)은 머리말에 키가 있기만 하면 머리말이 권위다. 빈 [] 도 기록된 값이라
    // 표 행으로 덮어쓰면 계산값과의 불일치(#293)가 숨는다. 스칼라 키는 값이 있을 때만 머리말을 우선한다.
    const listGroup = group.some(k => LIST_KEYS.has(k));
    const present = listGroup ? group.some(k => fm[k] !== undefined) : group.some(k => hasValue(fm[k]));
    if (present) continue;
    const key = group.find(k => table[k] !== undefined);
    if (!key) continue;
    const cell = table[key];
    if (LIST_KEYS.has(key)) {
      data[key] = splitListCell(cell);
    } else if (STATUS_KEYS.includes(key)) {
      statusRaw = EMPTY_CELL.test(cell) ? undefined : cell;
      // "Accepted — effective 2026-08-26; …" → 상태값은 첫 단어 Accepted. 원문은 status_raw 로 보존.
      // 영문 첫 단어가 없으면(예: "승인됨") 원문 셀을 넘겨 미매핑 경고 + status_raw 경로를 탄다.
      data[key] = leadingStatusWord(cell) ?? (EMPTY_CELL.test(cell) ? "" : cell);
    } else {
      data[key] = EMPTY_CELL.test(cell) ? "" : cell;
    }
    fromTable.add(key);
  }
  // 머리말·표 모두 상태가 없을 때만 본문 Status 줄을 쓴다. 표 출처 집계(fromTable)에는 넣지 않는다(표가 아니므로).
  const statusLine = parseStatusLine(text);
  const statusFromFm = STATUS_KEYS.some(k => hasValue(fm[k]));
  const statusFromTable = STATUS_KEYS.some(k => fromTable.has(k));
  if (statusLine !== null && !statusFromFm && !statusFromTable) {
    statusRaw = EMPTY_CELL.test(statusLine) ? undefined : statusLine;
    data.status = leadingStatusWord(statusLine) ?? (EMPTY_CELL.test(statusLine) ? "" : statusLine);
  }
  return { data, statusRaw, fromTable };
}
function recordTypeOf(rel) {
  const parts = rel.split("/");
  const base = parts.at(-1);
  if (RECORD_FILES[base]) return RECORD_FILES[base];
  for (const dir of parts.slice(0, -1).reverse()) {
    if (RECORD_DIRS[dir]) return RECORD_DIRS[dir];
  }
  return null;
}

function idFromFilename(rel) {
  const stem = baseName(rel).replace(/\.md$/i, "");
  const m = FILENAME_ID.exec(stem);
  return m ? m[1] : stem;
}
// fullRaw: 표 상태 셀 원문(있으면 status_raw 와 경고에 원문을 쓴다). 머리말 상태는 fullRaw 없이 기존 동작 그대로.
function normalizeStatus(raw, rel, warn, fullRaw) {
  if (raw == null) return { status: null };
  const shown = fullRaw ?? String(raw);
  const mapped = STATUS_MAP[String(raw).trim().toLowerCase()];
  if (!mapped) {
    warn(rel, `${rel}: status "${shown}" has no mapping to ${STATUSES.join("|")}; kept as status_raw`);
    return { status: null, status_raw: shown };
  }
  return mapped === shown ? { status: mapped } : { status: mapped, status_raw: shown };
}

function normalizeType(data, rel, recordType, warn) {
  const explicit = firstScalar(data, ["type"]);
  if (explicit) {
    if (TYPES.includes(explicit)) return explicit;
    warn(rel, `${rel}: type "${explicit}" is not one of ${TYPES.join("|")}; inferred from folder`);
  } else {
    const artifact = firstScalar(data, ["artifact_type"]);
    if (artifact) return ARTIFACT_TYPE_MAP[artifact] ?? "spec";
  }
  return recordType ?? "spec";
}

// supersedes 그래프(d → 대상)의 순환을 찾는다. 각 순환은 최소 id부터 돌린 형태로 한 번만 보고한다.
// 반환: [[A, B, A], ...] (마지막 원소는 처음 원소와 같다).
function findSupersedesCycles(docs, byId) {
  const state = new Map(); // 1: 현재 DFS 경로 위, 2: 방문 완료
  const stack = [];
  const seen = new Set();
  const out = [];
  const visit = id => {
    state.set(id, 1);
    stack.push(id);
    for (const t of byId.get(id).supersedes) {
      if (!byId.has(t)) continue; // 없는 대상은 기존 "not in the manifest" 오류가 맡는다.
      if (state.get(t) === 1) {
        const cyc = stack.slice(stack.indexOf(t));
        const start = cyc.indexOf(cyc.reduce((a, b) => (a < b ? a : b)));
        const rotated = [...cyc.slice(start), ...cyc.slice(0, start)];
        const key = rotated.join("\0");
        if (!seen.has(key)) {
          seen.add(key);
          out.push([...rotated, rotated[0]]);
        }
      } else if (!state.get(t)) {
        visit(t);
      }
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const d of docs) if (!state.get(d.id)) visit(d.id);
  return out;
}
// 목록(manifest)에 못 올라간 .md 의 사유. 이 목록은 check 가 보여 주기만 한다(manifest JSON 에는 들어가지 않는다).
// 반환: { manifest, errors, warnings, warnItems, unlisted, coverage, unparsedSupersededBy }
//  - warnItems: [{ path|null, message }] (warnings 와 같은 순서, path 는 GitHub annotation 용 문서 경로)
//  - unlisted: [{ path, reason }] reason ∈ unlisted_no_id | index_readme | internal | ignored | invalid_id
export const UNLISTED_REASONS = Object.freeze(["unlisted_no_id", "index_readme", "internal", "ignored", "invalid_id"]);
export function buildManifestFromSource(source) {
  const errors = [];
  const warnings = [];
  const warnItems = [];
  const warn = (p, message) => {
    warnings.push(message);
    warnItems.push({ path: p, message });
  };
  const unlisted = [];
  // 경로 → 해석하지 못한 superseded_by 값들. 판정(judgeSnapshot)만 쓰고 manifest 에는 싣지 않는다.
  const unparsedSupersededBy = new Map();
  const all = source.listMarkdown();
  // 무시 판정은 원천이 한다. 원천의 예외는 가리지 않고 그대로 전파한다.
  const ignored = new Set();
  for (const rel of all) if (source.isIgnored(rel, warn)) ignored.add(rel);
  for (const rel of all) if (ignored.has(rel)) unlisted.push({ path: rel, reason: "ignored" });
  const candidates = all.filter(rel => !ignored.has(rel));
  const docs = [];
  let fromFrontmatter = 0;
  let fromMetaTable = 0;
  let fromFilename = 0;
  let internal = 0;

  for (const rel of candidates) {
    const text = source.readFile(rel);
    const { data, statusRaw, fromTable } = readMeta(text);
    if (/^(true|yes)$/i.test(firstScalar(data, ["internal"]) ?? "")) {
      internal += 1;
      unlisted.push({ path: rel, reason: "internal" });
      continue;
    }
    const recordType = recordTypeOf(rel);
    let id = firstScalar(data, ID_KEYS);
    let idSource = "frontmatter";
    if (!id) {
      // 머리말 id 가 없으면 기록 칸(adr/·decisions/·history/·decision-log.md)에 있을 때만 파일명에서 추론한다.
      // 각 칸의 README 는 색인 문서라 기록으로 보지 않는다.
      if (!recordType) {
        unlisted.push({ path: rel, reason: "unlisted_no_id" });
        continue;
      }
      if (/^readme\.md$/i.test(baseName(rel))) {
        unlisted.push({ path: rel, reason: "index_readme" });
        continue;
      }
      id = idFromFilename(rel);
      idSource = "filename";
    } else if (ID_KEYS.some(k => fromTable.has(k) && data[k] === id)) {
      idSource = "table";
    }
    // 표 출처 집계: id 뿐 아니라 표에서 어떤 키라도 읽은 문서 수(표 N). id 출처 집계와 겹칠 수 있다.
    const readFromTable = fromTable.size > 0;
    if (!ID_PATTERN.test(id)) {
      warn(rel, `${rel}: id "${id}" does not match ${ID_PATTERN}; not listed`);
      unlisted.push({ path: rel, reason: "invalid_id" });
      continue;
    }
    // 키가 있는 문서만 새 필드를 싣는다(키 없는 문서의 출력은 기존과 바이트 단위로 같아야 한다).
    const supNotes = notesOf(data.supersedes);
    const sbNotes = notesOf(data.superseded_by);
    const scope = {};
    const supersededScope = scopeOf(data.superseded_scope);
    const remainingScope = scopeOf(data.remaining_valid_scope);
    if (supersededScope !== undefined) scope.superseded_scope = supersededScope;
    if (remainingScope !== undefined) scope.remaining_valid_scope = remainingScope;
    // 해석하지 못한 관계 값은 조용히 버리지 않고 경고로 남긴다(RPL-418, ADR-0009 §3.6).
    // superseded_by 의 해석 실패는 판정 입력이라 문서별로 기록한다(manifest 에는 싣지 않는다, 스키마 불변).
    const unparsedSup = [];
    const onRefError = field => (item, reason) => {
      warn(rel, `${rel}: ${field} 값 "${item}"은(는) 관계로 읽지 못해 제외했다 (${reason}). ID 또는 [[ID]] 형식만 쓴다`);
      if (field === "superseded_by") unparsedSup.push(item);
    };
    const entry = {
      id,
      type: normalizeType(data, rel, recordType, warn),
      ...normalizeStatus(firstScalar(data, STATUS_KEYS), rel, warn, statusRaw),
      owner: firstScalar(data, ["owner"]),
      supersedes: refsOf(data.supersedes, onRefError("supersedes")),
      superseded_by: [],
      ...(Object.keys(supNotes).length ? { supersedes_notes: supNotes } : {}),
      ...(Object.keys(sbNotes).length ? { superseded_by_notes: sbNotes } : {}),
      ...scope,
      path: rel,
      id_source: idSource,
    };
    entry._recorded_superseded_by = data.superseded_by === undefined ? null : refsOf(data.superseded_by, onRefError("superseded_by"));
    if (unparsedSup.length) unparsedSupersededBy.set(rel, unparsedSup);
    docs.push(entry);
    if (idSource === "frontmatter") fromFrontmatter += 1;
    else if (idSource === "filename") fromFilename += 1;
    if (readFromTable) fromMetaTable += 1;
  }

  const byId = new Map();
  for (const d of docs) {
    if (byId.has(d.id)) errors.push(`duplicate id "${d.id}": ${byId.get(d.id).path}, ${d.path}`);
    else byId.set(d.id, d);
  }
  for (const d of docs) {
    for (const target of d.supersedes) {
      const t = byId.get(target);
      if (!t) errors.push(`${d.path}: supersedes "${target}" which is not in the manifest`);
      else if (!t.superseded_by.includes(d.id)) t.superseded_by.push(d.id);
    }
  }
  for (const d of docs) {
    d.superseded_by.sort();
    const recorded = d._recorded_superseded_by;
    delete d._recorded_superseded_by;
    // 머리말에 superseded_by 키가 있으면(빈 [] 포함) 계산값과 같아야 한다. 키가 없을 때(null)만 비교하지 않는다.
    if (recorded !== null && recorded.join("\0") !== d.superseded_by.join("\0")) {
      errors.push(`${d.path}: recorded superseded_by [${recorded.join(", ")}] != computed [${d.superseded_by.join(", ")}]`);
    }
  }
  docs.sort((a, b) => a.id.localeCompare(b.id) || a.path.localeCompare(b.path));
  // 순환 supersedes(A→B→A, 더 긴 순환 포함, 자기 자신 포함)는 구조 오류다. 경로를 메시지에 싣는다(RPL-318).
  for (const cyc of findSupersedesCycles(docs, byId)) errors.push(`supersedes cycle: ${cyc.join(" -> ")}`);

  const manifest = {
    schema_version: 1,
    source: "frontmatter id (id|adr_id|decision_id|document_id) + record-folder filenames (adr/, decisions/, history/, decision-log.md)",
    documents: docs,
  };
  const unlistedCounts = Object.fromEntries(UNLISTED_REASONS.map(r => [r, 0]));
  for (const u of unlisted) unlistedCounts[u.reason] += 1;
  const coverage = {
    candidates: candidates.length - internal,
    listed: docs.length,
    from_frontmatter: fromFrontmatter,
    from_meta_table: fromMetaTable,
    from_filename: fromFilename,
    ignored: ignored.size,
    internal,
    unlisted: unlistedCounts,
  };
  return { manifest, errors, warnings, warnItems, unlisted, coverage, unparsedSupersededBy };
}
export function serializeManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
export function coverageLine(c) {
  // 표 출처는 0건이면 줄에서 뺀다(기존 출력 형식 유지).
  const table = c.from_meta_table ? `표 ${c.from_meta_table}, ` : "";
  return `coverage: 정본 후보 ${c.candidates}개 중 ${c.listed}개 목록화 (머리말 ${c.from_frontmatter}, ${table}파일명 추론 ${c.from_filename}; gitignore 제외 ${c.ignored}, internal 제외 ${c.internal})`;
}

// 제목(첫 H1). 판정 결과에 싣는다.
export function readTitle(text) {
  const m = /^#\s+(.+?)\s*$/m.exec(text);
  return m ? m[1] : null;
}

// supersedes 간선으로 자기 자신에 닿는 문서 id 집합(순환).
function cyclicIds(docs, byId) {
  const out = new Set();
  for (const d of docs) {
    const seen = new Set();
    const stack = [...d.supersedes];
    while (stack.length) {
      const t = stack.pop();
      if (t === d.id) {
        out.add(d.id);
        break;
      }
      if (seen.has(t) || !byId.has(t)) continue;
      seen.add(t);
      stack.push(...byId.get(t).supersedes);
    }
  }
  return out;
}

// 대체 표기의 부분 여부(규칙 12): X.superseded_by_notes[대체자] 또는 대체자.supersedes_notes[X] 가 "partial" 로 시작.
function partialNoteOf(doc, sid, byId) {
  const own = doc.superseded_by_notes?.[sid];
  if (own && /^partial/i.test(own)) return own;
  const other = byId.get(sid)?.supersedes_notes?.[doc.id];
  if (other && /^partial/i.test(other)) return other;
  return null;
}

// §3.4 선택 규칙 1~13을 위에서 아래로 첫 일치로 판정한다.
// 반환: { eligibility: effective|partial|uncertain|draft|excluded, reason, effective_scope, evidence }
export function judge(doc, byId, cyclic) {
  const sb = doc.superseded_by ?? [];
  const remaining = doc.remaining_valid_scope;
  const hasScopeField = doc.superseded_scope !== undefined || remaining !== undefined;
  const remainingNonEmpty = Array.isArray(remaining) && remaining.length > 0;
  const evidence = { superseded_by: sb, superseded_scope: doc.superseded_scope ?? null, remaining_valid_scope: remaining ?? null };

  if (cyclic.has(doc.id)) return { eligibility: "uncertain", reason: "cycle", evidence };
  // RPL-418 결정②: 해석하지 못한 superseded_by 값이 있으면 대체 관계를 알 수 없으므로 자동 인용하지 않는다. status보다 먼저 본다.
  if (doc.unparsed_relation?.length) return { eligibility: "uncertain", reason: "unparsed_relation", evidence: { ...evidence, unparsed: doc.unparsed_relation } };
  if (doc.status === "deprecated") return { eligibility: "excluded", reason: "deprecated", evidence };
  if (doc.status === "superseded") return { eligibility: "excluded", reason: "superseded_status", evidence };
  if (doc.status == null) return { eligibility: "uncertain", reason: "unmapped_status", evidence };
  if (doc.status === "draft") return { eligibility: "draft", reason: "draft", evidence };
  if (sb.length === 0) return { eligibility: "effective", reason: null, evidence };
  // ADR-0009 개정(2026-12-08, RPL-357): 대체자 2건 이상은 "모든" 대체자가 partial 이고 남은 범위가 있을 때만 partial 이다.
  // 규칙 7(모두 partial + remaining 있음) → partial, 규칙 8(모두 partial, remaining 없음) → scope_field_conflict,
  // 규칙 9(partial 아닌 대체자 존재) → multiple_superseders.
  if (sb.length >= 2) {
    const partialNotes = sb.map(sid => ({ superseder: sid, note: partialNoteOf(doc, sid, byId) }));
    if (partialNotes.some(p => !p.note)) return { eligibility: "uncertain", reason: "multiple_superseders", evidence };
    evidence.partial_notes = partialNotes;
    if (!remainingNonEmpty) return { eligibility: "uncertain", reason: "scope_field_conflict", evidence };
    return { eligibility: "partial", reason: null, effective_scope: remaining, evidence };
  }

  const note = partialNoteOf(doc, sb[0], byId);
  evidence.partial_note = note;
  if (!hasScopeField) return { eligibility: "excluded", reason: "superseded_unscoped", evidence };
  if (!remainingNonEmpty) {
    if (note) return { eligibility: "uncertain", reason: "scope_field_conflict", evidence };
    return { eligibility: "excluded", reason: "superseded_full", evidence };
  }
  return { eligibility: "partial", reason: null, effective_scope: remaining, evidence };
}

// 목록에 없는 문서가 스스로 폐기·전체 대체됐다고 적었는지 본다. 판정 규칙은 judge 를 그대로 쓴다(RPL-608).
export function isRetiredText(text) {
  const { data, statusRaw } = readMeta(text);
  const quiet = () => {};
  return judge({
    id: "",
    ...normalizeStatus(firstScalar(data, STATUS_KEYS), "", quiet, statusRaw),
    superseded_by: refsOf(data.superseded_by, quiet),
    superseded_by_notes: notesOf(data.superseded_by),
    superseded_scope: scopeOf(data.superseded_scope),
    remaining_valid_scope: scopeOf(data.remaining_valid_scope),
  }, new Map(), new Set()).eligibility === "excluded";
}

export function keywordsOf(topic) {
  return (topic ?? "").split(/[\s,]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
}

// 선택 정렬(CLI --sort relevance, Owner 승인 2026-12-22). 맞은 검색어 수(matched) 내림차순이고 동점은 입력 순서를 유지한다.
// 원본 배열을 바꾸지 않는다. 결과 집합·필드·점수는 바꾸지 않는다(순서만 바꾼다). 기본 동작은 이 함수를 타지 않는다.
export function sortByRelevance(results) {
  return results
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (b.r.matched?.length ?? 0) - (a.r.matched?.length ?? 0) || a.i - b.i)
    .map(x => x.r);
}

// 본문 H1~H3 소제목(코드 펜스 안 줄 제외). 매칭 전용이다. 응답·manifest에는 싣지 않는다(ADR-0009 §3.1, RPL-418).
export function readHeadings(text) {
  const out = [];
  let fence = null;
  for (const line of bodyAfterFrontmatter(text)) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (fence === null) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const h = /^ {0,3}#{1,3}[ \t]+(.+?)[ \t]*$/.exec(line);
    if (h) out.push(h[1]);
  }
  return out;
}

// ASCII 영숫자 키워드는 단어 경계에서만 일치한다. 영어 굴절 접미사(s·es·d·ed·r·er·ing)는 허용한다(resolve→resolver).
// 비ASCII 키워드(한국어 등)는 조사가 붙으므로 부분 일치를 유지한다. 하이픈·점은 경계다(ADR ID 0013 일치).
const WORD_SUFFIX = "(?:s|es|d|ed|r|er|ing)?";
function keyMatches(field, key) {
  if (!/^[\x00-\x7f]+$/.test(key) || !/[a-z0-9]/.test(key)) return field.includes(key);
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9])${esc}${WORD_SUFFIX}(?![a-z0-9])`).test(field);
}

// 키워드 매칭(ADR-0009 §3.1, RPL-418 Owner 결정 2026-12-08).
// id·경로·제목·범위 항목은 V0 그대로 대소문자 무시 부분 일치다(회귀 0). 단어 경계는 소제목(H1~H3)에만 적용한다.
// 소제목의 ASCII 키워드는 단어 경계 + 굴절 접미사만 일치한다. 비ASCII 키워드는 소제목도 부분 일치다.
function matchTopic(doc, keys) {
  const plain = [doc.id, doc.path, doc.title ?? "", ...(doc.superseded_scope ?? []), ...(doc.remaining_valid_scope ?? [])].map(f => String(f).toLowerCase());
  const heads = (doc.headings ?? []).map(h => String(h).toLowerCase());
  return keys.filter(k => plain.some(f => f.includes(k)) || heads.some(h => keyMatches(h, k)));
}

// 한 레포의 문서 목록을 판정한다. 그래프(대체 관계)는 타입 필터와 무관하게 전체 문서로 만든다.
export function judgeRepo(repoId, docs, opts, keys) {
  const byId = new Map(docs.map(d => [d.id, d]));
  const cyclic = cyclicIds(docs, byId);
  const results = [];
  const excluded = [];
  for (const d of docs) {
    if (!opts.types.includes(d.type)) continue;
    const matched = keys.length ? matchTopic(d, keys) : [];
    if (keys.length && matched.length === 0) continue;
    const j = judge(d, byId, cyclic);
    const base = { repo: repoId, id: d.id, path: d.path, type: d.type, title: d.title ?? null, status: d.status, ...(d.status_raw !== undefined ? { status_raw: d.status_raw } : {}) };
    let eligibility = j.eligibility;
    let reason = j.reason;
    if (eligibility === "draft" && !opts.includeDraft) {
      eligibility = "excluded";
      reason = "draft_hidden";
    }
    if (eligibility === "partial" && opts.noPartial) {
      eligibility = "excluded";
      reason = "partial_hidden";
    }
    if (eligibility === "excluded") {
      excluded.push({ ...base, reason, superseded_by: d.superseded_by, evidence: j.evidence });
    } else {
      results.push({ ...base, eligibility, ...(reason ? { reason } : {}), effective_scope: j.effective_scope ?? null, superseded_by: d.superseded_by, matched });
    }
  }
  return { results, excluded };
}

// ---------- 결정 기록 파일의 결정 하나하나 (RPL-683) ----------
// decision-log.md 는 파일 하나에 결정 여러 개를 담는다. 파일 자체의 판정과 목록(manifest)은 그대로 두고 "## DEC-<번호> — 제목" 절을 따로 판정한다.
// 결정이 effective 여도 그것이 가리키는 계약 문서의 발효를 뜻하지 않는다. 읽지 못하거나 애매하면 유효로 추정하지 않는다(uncertain).
const DECISION_HEADING = /^(DEC-\d+) — \S/;
const DECISION_ID = /DEC-\d+/g;
const HIDDEN_DECISION = /^ {0,3}#{1,2}[ \t]+[*_]*DEC-\d/;
const NOT_IN_FORCE = /^[`"']?(?:(?:draft|proposed|candidate|in[_ -]review|not[_ -](?:accepted|approved|effective)|superseded|deprecated|retired|rejected|deferred|experiment|open|pending|unconfirmed|withdrawn)(?![a-z])|초안|제안|후보|검토|보류|거절|기각|폐기|대체|미승인|미발효|발효 전|승인 전)/i;
const STATE_NAME = /lifecycle|status|상태|document_review/;
const RELATION_NAME = /^(?:partial(?:ly)?_)?(supersedes|superseded_by)$/;
// 승인 전이거나 채택하지 않은 결정 상태(STATUS_MAP 에 없는 것). rejected 는 따로 본다.
const NOT_ACCEPTED = new Set(["deferred", "experiment", "open"]);

// "칸 이름: 값" 줄 하나를 읽는다. 앞의 인용·목록·강조 기호는 떼고, 이름은 소문자에 공백·하이픈을 _ 로 맞춘다. 칸이 아니면 빈 이름이다.
function fieldOf(text) {
  const at = text.search(/[:：]/);
  if (at < 0 || at > 160) return { name: "", value: "" };
  const name = text.slice(0, at).replace(/^[\s>*+-]+/, "").replace(/[\s*]+$/, "").toLowerCase().replace(/[\s-]+/g, "_");
  return { name, value: text.slice(at + 1).replace(/^[\s*]+/, "").trimEnd() };
}
const isStatusField = text => /^(?:status|상태)$/.test(fieldOf(text).name);

// 결정 기록 원문을 H1·H2 절로 나눈다. 코드 펜스와 HTML 주석 안의 제목은 절로 보지 않는다.
// 반환: [{ heading, start, end, lines: [{ text, hidden }], broken }]. broken 은 펜스·주석이 닫히지 않았거나 그 안에 결정 제목이 묻힌 절이다.
// 뒤 결정의 펜스가 앞의 열린 펜스를 닫으면 닫힌 것처럼 보이므로, 묻힌 결정 제목도 애매한 것으로 본다. 그 줄 번호는 cut 이다.
function splitSections(text) {
  const lines = text.split("\n");
  const skip = lines.length - bodyAfterFrontmatter(text).length;
  const sections = [];
  let cur = null;
  let fence = null;
  let comment = false;
  for (let i = skip; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    let hidden = fence !== null || comment;
    if (fence !== null) {
      const close = /^ {0,3}(`{3,}|~{3,})$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
    } else if (comment) {
      if (line.includes("-->")) comment = false;
    } else {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open && (open[1][0] === "~" || !open[2].includes("`"))) {
        fence = open[1];
        hidden = true;
      } else if (/^ {0,3}<!--/.test(line)) {
        comment = !line.includes("-->");
        hidden = true;
      }
    }
    const h = hidden ? null : /^ {0,3}#{1,2}[ \t]+(\S.*)$/.exec(line);
    if (h) {
      if (cur) cur.end = i;
      cur = { heading: h[1], start: i, end: lines.length, lines: [], broken: false, cut: null };
      sections.push(cur);
    } else if (cur) {
      cur.lines.push({ text: line, hidden });
      if (hidden && cur.cut === null && HIDDEN_DECISION.test(line)) Object.assign(cur, { cut: i, broken: true });
    }
  }
  if (cur && (fence !== null || comment)) cur.broken = true;
  return sections;
}

// 절 안의 구조화된 대체 필드. 값은 코드 펜스 안에도 적혀 있어 펜스를 가리지 않고 읽는다.
// 반환: { by: 비어 있지 않은 superseded_by 값들, targets: supersedes 가 가리키는 결정 id 들 }
function relationsOf(lines) {
  const by = [];
  const targets = [];
  const isItem = t => /^\s*[-*+]\s/.test(t);
  for (let i = 0; i < lines.length; i++) {
    const { name, value: inline } = fieldOf(lines[i].text);
    const kind = RELATION_NAME.exec(name)?.[1];
    if (!kind) continue;
    const values = [inline];
    let next = i + 1;
    if (!inline) while (next < lines.length && !lines[next].text.trim()) next += 1;
    // 목록 항목과 이어진 줄까지 값으로 본다. 빈 줄·제목·펜스·다음 "키:" 줄에서 끝난다.
    if (inline || next === i + 1 || /^\s*(?:[-*+]\s|[^\s\w]*[A-Z]+-\d)/.test(lines[next]?.text ?? "")) {
      for (; next < lines.length; next++) {
        const t = lines[next].text;
        if (!t.trim() || /^\s*(?:#|```|~~~|---)/.test(t) || RELATION_NAME.test(fieldOf(t).name) || (!isItem(t) && /^(?!DEC-\d)\S[^:：]{0,40}[:：]/.test(t))) break;
        values.push(t.replace(/^\s*[-*+]\s+/, "").trim());
      }
    }
    const found = values.filter(v => v && !/^\[\s*\]/.test(v) && !isNoneItem(v));
    if (kind === "supersedes") targets.push(...found.flatMap(v => v.match(DECISION_ID) ?? []));
    else by.push(...found);
  }
  return { by, targets };
}

// 상태 값 하나를 판정한다. 값이 정확히 accepted·accepted_with_constraints 일 때만 effective 다.
function judgeDecisionStatus(raw) {
  const key = raw.toLowerCase();
  const mapped = STATUS_MAP[key];
  if (mapped === "superseded") return { eligibility: "excluded", reason: "superseded_status", status: mapped };
  if (mapped === "deprecated") return { eligibility: "excluded", reason: "deprecated", status: mapped };
  if (key === "rejected") return { eligibility: "excluded", reason: "decision_not_accepted", status: null };
  if (mapped === "draft" || NOT_ACCEPTED.has(key)) return { eligibility: "draft", reason: "decision_not_accepted", status: "draft" };
  if (raw === "accepted" || raw === "accepted_with_constraints") return { eligibility: "effective", reason: null, status: "accepted" };
  return { eligibility: "uncertain", reason: /^accepted/i.test(raw) ? "decision_status_note" : "unmapped_status", status: null };
}

// 결정 기록 파일들의 결정을 판정한다. logs: [{ doc, text, judged(파일 자체의 judge 결과) }], docIds: 목록에 있는 문서 id.
// 대체 관계와 id 중복은 같은 저장소의 결정 기록 전체에서 본다.
function judgeDecisions(logs, docIds) {
  const count = new Map();
  const supersededBy = new Map();
  const statusReplaced = new Set();
  const parsed = [];
  for (const log of logs) {
    for (const s of splitSections(log.text)) {
      const own = /^[*_]*(DEC-\d+)/.exec(s.heading)?.[1] ?? null;
      if (own) count.set(own, (count.get(own) ?? 0) + 1);
      const relations = relationsOf(s.lines);
      for (const t of relations.targets) if (t !== own) supersededBy.set(t, [...(supersededBy.get(t) ?? []), ...(own ? [own] : [])]);
      for (const { text } of s.lines) {
        if (!isStatusField(text) || !text.replaceAll("대체하지", "").includes("대체")) continue;
        for (const t of text.match(DECISION_ID) ?? []) if (t !== own) statusReplaced.add(t);
      }
      if (DECISION_HEADING.test(s.heading)) parsed.push({ ...log, ...s, id: own, by: relations.by });
    }
  }
  const out = new Map();
  for (const s of parsed) {
    const key = `${s.doc.path}\0${s.id}`;
    // 같은 id 의 절이 여럿이면 항목은 하나로 내고 제목은 모두 매칭에 쓴다.
    if (out.has(key)) {
      out.get(key).headings.push(s.heading);
      continue;
    }
    const headEnd = s.lines.findIndex(l => !l.hidden && /^ {0,3}#{3,6}[ \t]/.test(l.text));
    const head = (headEnd < 0 ? s.lines : s.lines.slice(0, headEnd)).filter(l => !l.hidden);
    const statusLines = head.filter(l => isStatusField(l.text));
    const raw = statusLines.length === 1 ? /^ {0,3}\*\*Status:\*\*\s*(.*)$/.exec(statusLines[0].text)?.[1].trim() : null;
    const by = [...new Set([...s.by.flatMap(v => v.match(DECISION_ID) ?? []), ...(supersededBy.get(s.id) ?? [])])].sort();
    // 펜스 안의 목록 항목("- Status: candidate")은 저장 항목 예시라 상태 칸으로 보지 않는다.
    const conflict = s.lines.some(l => {
      const { name, value } = fieldOf(l.text);
      return l !== statusLines[0] && STATE_NAME.test(name) && NOT_IN_FORCE.test(value) && !(l.hidden && /^\s*[-*+]\s/.test(l.text));
    });
    const uncertain = (reason, status = null) => ({ eligibility: "uncertain", reason, status });
    let j;
    if (count.get(s.id) > 1 || docIds.has(s.id)) j = uncertain("duplicate_decision_id");
    else if (s.broken || !raw) j = uncertain("decision_status_unreadable");
    else {
      j = judgeDecisionStatus(raw);
      if (j.eligibility === "effective" || j.eligibility === "uncertain") {
        if (s.by.length || supersededBy.has(s.id) || statusReplaced.has(s.id)) j = uncertain("decision_relation", j.status);
        else if (conflict) j = uncertain("decision_status_conflict", j.status);
      }
    }
    // 파일 자체가 폐기·대체됐으면 결정도 제외하고, 파일 판정이 불확실하거나 부분 유효면 유효로 내지 않는다.
    if (s.judged.eligibility === "excluded") j = { ...j, eligibility: "excluded", reason: s.judged.reason };
    else if (j.eligibility === "effective" && !["effective", "draft"].includes(s.judged.eligibility)) j = uncertain(s.judged.reason ?? "decision_relation", j.status);
    out.set(key, { ...j, id: s.id, path: s.doc.path, type: s.doc.type, title: s.heading, headings: [s.heading], superseded_by: by, ...(raw && raw !== j.status ? { status_raw: raw } : {}) });
  }
  return [...out.values()];
}

// 결정 항목을 기존 결과 항목 형식으로 만든다. 주제 검색어(keys)나 결정 id 하나(opts.decisionId, show 용)가 있을 때만 부른다.
function selectDecisions(repoId, decisions, opts, keys) {
  const results = [];
  const excluded = [];
  for (const d of decisions) {
    if (!opts.types.includes(d.type)) continue;
    if (opts.decisionId && d.id !== opts.decisionId) continue;
    const matched = keys.filter(k => [d.id, ...d.headings].some(f => f.toLowerCase().includes(k)));
    if (keys.length && matched.length === 0) continue;
    const base = { repo: repoId, id: d.id, path: d.path, type: d.type, title: d.title, status: d.status, ...(d.status_raw !== undefined ? { status_raw: d.status_raw } : {}) };
    if (d.eligibility === "excluded" || (d.eligibility === "draft" && !opts.includeDraft)) {
      excluded.push({ ...base, reason: d.reason, superseded_by: d.superseded_by, evidence: { superseded_by: d.superseded_by, superseded_scope: null, remaining_valid_scope: null } });
    } else {
      results.push({ ...base, eligibility: d.eligibility, ...(d.reason ? { reason: d.reason } : {}), effective_scope: null, superseded_by: d.superseded_by, matched });
    }
  }
  return { results, excluded };
}

// 결정 기록 원문에서 결정 하나의 본문만 잘라 낸다. 같은 id 의 절이 여럿이면 모두 이어 붙인다. 없으면 null.
// 닫히지 않은 펜스·주석에 다른 결정이 묻혀 있으면 그 앞에서 자른다.
export function decisionBody(text, id) {
  const lines = text.split("\n");
  const own = splitSections(text).filter(s => DECISION_HEADING.exec(s.heading)?.[1] === id);
  return own.length ? own.map(s => lines.slice(s.start, s.cut ?? s.end).join("\n")).join("\n") : null;
}

// effective_from(발효일, frontmatter 키 하나만 읽는다. RPL-573 §12.3).
// 반환: { value: "YYYY-MM-DD" | null, invalid: boolean }. 키 없음·null·~·빈 값은 invalid가 아니다.
const EFFECTIVE_FROM_RE = /^\d{4}-\d{2}-\d{2}$/;
export function readEffectiveFrom(text) {
  const raw = parseFrontmatter(text)?.effective_from;
  if (raw === undefined) return { value: null, invalid: false };
  if (Array.isArray(raw)) return { value: null, invalid: raw.length > 0 };
  if (raw === "" || raw === "null" || raw === "~") return { value: null, invalid: false };
  if (!EFFECTIVE_FROM_RE.test(raw)) return { value: null, invalid: true };
  const [y, m, d] = raw.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const real = dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  return real ? { value: raw, invalid: false } : { value: null, invalid: true };
}

// 레포 한 개의 커밋 스냅샷을 판정한다. 목록 존재·구조·drift 확인 뒤 문서를 읽어 판정까지 한다.
// ref 는 메시지에 쓰는 이름(예: origin/main). 반환: { state, warnings: [{code, message}], judged }
//  - state: ok | manifest_missing | structure_error | drift
//  - warnings: 목록 경고(manifest_warning), 문서 누락(doc_missing), 그리고 state 가 ok 가 아니면 그 사유 1건. 순서 고정.
//  - judged: ok 일 때만 { results, excluded, decisions? }, 아니면 null
//    decisions(RPL-683): 결정 기록 파일에서 맞은 결정 { results, excluded }. 맞은 것이 없으면 없다.
//    호출자는 이것을 모든 저장소의 문서 뒤에 붙인다(기존 문서의 순서와 서버 상한 안의 자리를 바꾸지 않는다).
// v2 (true): MCP 스키마 v2용. 항목에 effective_from 과 내부 표지 effective_from_invalid 를 붙이고,
//   doc_missing 문서를 excluded 에 reason "source_removed" 로 남긴다. CLI 는 이 옵션을 쓰지 않아 출력이 그대로다.
//   effective_from_invalid 경고는 여기서 만들지 않는다. 응답에 실제로 나온 항목을 본 서버가 고른다.
// inspect(선택): 판정이 끝난 뒤 한 번 부른다. 원천을 더 읽는 호출자(knowledge-candidates)용이며 반환값과 판정은 바꾸지 않는다.
export function judgeSnapshot({ repoId, ref, source, opts, keys, v2 = false, inspect = null }) {
  const warnings = [];
  const stop = (state, message) => {
    warnings.push({ code: state, message });
    return { state, warnings, judged: null };
  };
  if (!source.exists(MANIFEST_FILE)) return stop("manifest_missing", `${MANIFEST_FILE} 없음 (${ref})`);
  const committed = source.readFile(MANIFEST_FILE);

  const built = buildManifestFromSource(source);
  for (const w of built.warnings) warnings.push({ code: "manifest_warning", message: w });
  if (built.errors.length > 0) {
    return stop("structure_error", `manifest 구조 오류 ${built.errors.length}건 (제외): ${built.errors[0]}`);
  }
  if (serializeManifest(built.manifest) !== committed) {
    return stop("drift", `${MANIFEST_FILE} 이 ${ref} 원본과 다르다 (제외). 생성: ohmyai knowledge manifest <docs-repo> --apply`);
  }

  const docs = [];
  const missing = [];
  const logs = [];
  const dateByPath = new Map();
  for (const d of built.manifest.documents) {
    if (!source.exists(d.path)) {
      warnings.push({ code: "doc_missing", message: `${d.id}: ${d.path} 파일 없음 (제외)` });
      missing.push(d);
      continue;
    }
    // 본문은 제목을 읽으려고 이미 읽는다. 소제목도 같은 텍스트에서 뽑아 추가 읽기를 만들지 않는다.
    const text = source.readFile(d.path);
    if (v2) dateByPath.set(d.path, readEffectiveFrom(text));
    const unparsed = built.unparsedSupersededBy.get(d.path);
    docs.push({ ...d, title: readTitle(text), headings: readHeadings(text), ...(unparsed ? { unparsed_relation: unparsed } : {}) });
    if (RECORD_FILES[baseName(d.path)]) logs.push({ doc: docs.at(-1), text });
  }
  // doc_missing 문서는 판정 대상에서만 빠진다. 대체 그래프는 나머지로 만든다.
  const judged = judgeRepo(repoId, docs, opts, keys);
  inspect?.({ source, docs, judged, unlisted: built.unlisted });
  if (logs.length && (keys.length || opts.decisionId)) {
    const byId = new Map(docs.map(d => [d.id, d]));
    const cyclic = cyclicIds(docs, byId);
    const judgedLogs = logs.map(l => ({ ...l, judged: judge(l.doc, byId, cyclic) }));
    const decisions = selectDecisions(repoId, judgeDecisions(judgedLogs, new Set(byId.keys())), opts, keys);
    if (decisions.results.length || decisions.excluded.length) judged.decisions = decisions;
  }
  if (!v2) return { state: "ok", warnings, judged };

  for (const r of [...judged.results, ...judged.excluded]) {
    const date = dateByPath.get(r.path);
    r.effective_from = date.value;
    r.effective_from_invalid = date.invalid;
  }
  // 원천에서 빠진 문서: 목록 값만 쓴다. title·effective_from은 null, 경고는 doc_missing 하나만 유지한다.
  for (const d of missing) {
    if (!opts.types.includes(d.type)) continue;
    const matched = keys.length ? matchTopic({ id: d.id, path: d.path, title: null, superseded_scope: d.superseded_scope, remaining_valid_scope: d.remaining_valid_scope, headings: [] }, keys) : [];
    if (keys.length && matched.length === 0) continue;
    judged.excluded.push({
      repo: repoId, id: d.id, path: d.path, type: d.type, title: null, status: d.status,
      ...(d.status_raw !== undefined ? { status_raw: d.status_raw } : {}),
      reason: "source_removed", superseded_by: d.superseded_by, effective_from: null, effective_from_invalid: false,
    });
  }
  // 기본 정렬은 목록과 같은 기준(id, path, localeCompare)이다. 원천 제거 항목을 섞어도 순서 규칙이 같다.
  judged.excluded.sort((a, b) => a.id.localeCompare(b.id) || a.path.localeCompare(b.path));
  return { state: "ok", warnings, judged };
}
