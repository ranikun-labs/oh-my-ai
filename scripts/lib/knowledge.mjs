// RPL-295 docs 레포 AI 지식 구조 도구 (ohmyai knowledge init|manifest|check).
// 근거: shared-ai-architecture ADR-0008 §3.2 (docs 레포 4칸: 정본·adr/·decisions/·history/).
// 안전 경계:
//  - init 은 기본 계획만 출력한다. --apply 일 때만 "없는" 파일을 만든다(wx 플래그, 덮어쓰기 0건).
//  - manifest 는 기본 stdout 출력. --apply 일 때만 <root>/knowledge-manifest.json 을 쓴다.
//  - check 는 읽기 전용. 구조 오류 또는 목록 drift 면 exit 1.
//  - 상태값처럼 기존 관례와 어긋나는 값은 경고(warning)이며 실패시키지 않는다(Owner 결정, RPL-295).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runKnowledgeResolve } from "./knowledge-resolve.mjs";

export const MANIFEST_FILE = "knowledge-manifest.json";
export const TEMPLATE_FILE = "templates/knowledge-frontmatter.md";
export const TYPES = Object.freeze(["spec", "adr", "decision", "history"]);
export const STATUSES = Object.freeze(["draft", "accepted", "superseded", "deprecated"]);

// 기록 칸 폴더 이름 → type. 경로 중 어느 깊이에 있어도 인정한다(기존 관례 우선).
const RECORD_DIRS = Object.freeze({ adr: "adr", decisions: "decision", history: "history" });
// 단일 파일 기록 관례(finance 계열). 폴더가 아니어도 decisions 칸으로 인정한다.
const RECORD_FILES = Object.freeze({ "decision-log.md": "decision" });
// 정본 후보에서 빼는 디렉터리: 원문 입력·템플릿·도구 디렉터리.
const SKIP_DIRS = new Set([".git", "node_modules", "source-inputs", "templates", ".github"]);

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

// 참조 목록: 없음 항목을 뺀 뒤 앞 id 토큰만 쓴다.
function refsOf(v) {
  return [...new Set(listOf(v).filter(x => !isNoneItem(x)).map(x => /^[A-Za-z0-9][A-Za-z0-9._-]*/.exec(String(x).trim())?.[0]).filter(Boolean))].sort();
}

// 부가 설명 보존 (RPL-318): "ADR-0018 (partial: …)" → { "ADR-0018": "partial: …" }. 설명 없는 항목은 넣지 않는다.
// id 대조는 refsOf 그대로이므로 설명 유무가 계산·대조 결과를 바꾸지 않는다. 키는 정렬해 출력을 결정적으로 만든다.
function notesOf(v) {
  const out = {};
  for (const x of listOf(v)) {
    if (isNoneItem(x)) continue;
    const s = String(x).trim();
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(.*)$/.exec(s);
    if (!m) continue;
    let rest = m[2].trim();
    if (rest.startsWith("(") && rest.endsWith(")")) rest = rest.slice(1, -1).trim();
    if (rest && !Object.hasOwn(out, m[1])) out[m[1]] = rest;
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
function bodyAfterFrontmatter(text) {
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

// ---------- scan ----------

function walkMarkdown(root) {
  const out = [];
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    const abs = path.join(root, rel);
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      // 심볼릭 링크는 따라가지 않는다(레포 밖 문서 유입 방지).
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(childRel);
      } else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) {
        out.push(childRel);
      }
    }
  }
  return out.sort();
}

// git 이 무시하는 경로를 거른다. git 레포가 아니면 거르지 않고 경고만 남긴다.
function gitIgnored(root, rels, warn) {
  if (rels.length === 0) return new Set();
  const inside = spawnSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
  if (inside.status !== 0) {
    warn(null, "not a git work tree: .gitignore filtering skipped");
    return new Set();
  }
  const r = spawnSync("git", ["-C", root, "check-ignore", "--stdin", "-z"], { input: rels.join("\0"), encoding: "utf8" });
  // exit 0: 일부 무시됨, 1: 무시 없음, 그 밖: 오류
  if (r.status !== 0 && r.status !== 1) {
    warn(null, `git check-ignore failed (exit ${r.status}): .gitignore filtering skipped`);
    return new Set();
  }
  return new Set(r.stdout.split("\0").filter(Boolean));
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
  const stem = path.posix.basename(rel).replace(/\.md$/i, "");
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
// 반환: { manifest, errors, warnings, warnItems, unlisted, coverage }
//  - warnItems: [{ path|null, message }] (warnings 와 같은 순서, path 는 GitHub annotation 용 문서 경로)
//  - unlisted: [{ path, reason }] reason ∈ unlisted_no_id | index_readme | internal | ignored | invalid_id
export const UNLISTED_REASONS = Object.freeze(["unlisted_no_id", "index_readme", "internal", "ignored", "invalid_id"]);
export function buildManifest(rootInput) {
  const root = path.resolve(rootInput);
  const errors = [];
  const warnings = [];
  const warnItems = [];
  const warn = (p, message) => {
    warnings.push(message);
    warnItems.push({ path: p, message });
  };
  const unlisted = [];
  const all = walkMarkdown(root);
  const ignored = gitIgnored(root, all, warn);
  for (const rel of all) if (ignored.has(rel)) unlisted.push({ path: rel, reason: "ignored" });
  const candidates = all.filter(rel => !ignored.has(rel));
  const docs = [];
  let fromFrontmatter = 0;
  let fromMetaTable = 0;
  let fromFilename = 0;
  let internal = 0;

  for (const rel of candidates) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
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
      if (/^readme\.md$/i.test(path.posix.basename(rel))) {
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
    const entry = {
      id,
      type: normalizeType(data, rel, recordType, warn),
      ...normalizeStatus(firstScalar(data, STATUS_KEYS), rel, warn, statusRaw),
      owner: firstScalar(data, ["owner"]),
      supersedes: refsOf(data.supersedes),
      superseded_by: [],
      ...(Object.keys(supNotes).length ? { supersedes_notes: supNotes } : {}),
      ...(Object.keys(sbNotes).length ? { superseded_by_notes: sbNotes } : {}),
      ...scope,
      path: rel,
      id_source: idSource,
    };
    entry._recorded_superseded_by = data.superseded_by === undefined ? null : refsOf(data.superseded_by);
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
  return { manifest, errors, warnings, warnItems, unlisted, coverage };
}

export function serializeManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function coverageLine(c) {
  // 표 출처는 0건이면 줄에서 뺀다(기존 출력 형식 유지).
  const table = c.from_meta_table ? `표 ${c.from_meta_table}, ` : "";
  return `coverage: 정본 후보 ${c.candidates}개 중 ${c.listed}개 목록화 (머리말 ${c.from_frontmatter}, ${table}파일명 추론 ${c.from_filename}; gitignore 제외 ${c.ignored}, internal 제외 ${c.internal})`;
}

// ---------- init ----------

function findDir(root, name) {
  for (const base of ["", "docs"]) {
    const rel = base ? `${base}/${name}` : name;
    const st = safeLstat(path.join(root, rel));
    if (st?.isDirectory()) return rel;
  }
  return null;
}

function findFile(root, name) {
  for (const base of ["", "docs"]) {
    const rel = base ? `${base}/${name}` : name;
    if (safeLstat(path.join(root, rel))?.isFile()) return rel;
  }
  return null;
}

function safeLstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

const SLOT_README = {
  adr: "# ADR\n\n설계 결정 기록. 확정 후 본문은 바꾸지 않는다. 바꿀 땐 새 ADR을 쓰고 기존 ADR은 `status: superseded`, 새 ADR은 `supersedes: [<기존 id>]`.\n",
  decisions: "# Decisions\n\nOwner 의사결정 로그. 추가만 한다. 한 줄 형식: 날짜 · 결정 · 근거 링크 · Jira 키.\n",
  history: "# History\n\n폐기안·조사 기록. 추가만 한다.\n",
};

export const FRONTMATTER_TEMPLATE = `---
id: <레포 안에서 유일. 예: ADR-0001, DEC-0001, spec.auth-token>
type: <spec | adr | decision | history>
status: <draft | accepted | superseded | deprecated>
owner: <책임 역할 또는 팀>
supersedes: []
---

<!--
oh-my-ai knowledge 머리말 템플릿 (RPL-295).
- id 가 있는 문서만 knowledge-manifest.json 에 들어간다. adr/·decisions/·history/ 의 문서는 id 가 없으면 파일명에서 추론한다.
- 기존 키도 그대로 읽는다: adr_id·decision_id·document_id → id, document_status·lifecycle_status → status, artifact_type → type.
- superseded_by 는 적지 않는다. 목록 생성 때 supersedes 로부터 계산한다.
- 목록 갱신: ohmyai knowledge manifest <docs-repo> --apply / 검사: ohmyai knowledge check <docs-repo>
-->
`;

const README_FIRST_LINE = /^이 레포는 .+의 정본 spec이다\.?$/;

// 반환: { root, actions: [{kind:"create"|"exists"|"manual", path, note, content?}], errors, warnings }
export function planInit(rootInput) {
  const root = path.resolve(rootInput);
  const actions = [];
  const st = safeLstat(root);
  if (!st?.isDirectory()) return { root, actions, errors: [`not a directory: ${rootInput}`], warnings: [] };
  const base = safeLstat(path.join(root, "docs"))?.isDirectory() ? "docs" : "";
  const at = name => (base ? `${base}/${name}` : name);

  actions.push({ kind: "exists", path: ".", note: "정본: 현재 위치 유지 (이동하지 않음)" });
  for (const slot of ["adr", "decisions", "history"]) {
    const dir = findDir(root, slot);
    if (dir) {
      actions.push({ kind: "exists", path: `${dir}/`, note: `${slot} 칸: 기존 폴더 사용` });
      continue;
    }
    if (slot === "decisions") {
      const log = findFile(root, "decision-log.md");
      if (log) {
        actions.push({ kind: "exists", path: log, note: "decisions 칸: 기존 decision-log.md 사용" });
        continue;
      }
    }
    actions.push({ kind: "create", path: `${at(slot)}/README.md`, note: `${slot} 칸 신설`, content: SLOT_README[slot] });
  }

  const readme = safeLstat(path.join(root, "README.md"));
  const repoName = path.basename(root);
  if (!readme) {
    actions.push({
      kind: "create",
      path: "README.md",
      note: "README 첫 줄 안내",
      content: `이 레포는 ${repoName}의 정본 spec이다.\n\n# ${repoName}\n\n문서 머리말 형식: \`${TEMPLATE_FILE}\`. 문서 목록: \`${MANIFEST_FILE}\`.\n`,
    });
  } else {
    // 맨 앞 YAML 머리말을 건너뛴 뒤 첫 비어 있지 않은 줄로 판단한다(RPL-306).
    const first = bodyAfterFrontmatter(fs.readFileSync(path.join(root, "README.md"), "utf8")).find(l => l.trim()) ?? "";
    if (README_FIRST_LINE.test(first.trim())) actions.push({ kind: "exists", path: "README.md", note: "README 첫 줄 안내 있음" });
    else actions.push({ kind: "manual", path: "README.md", note: `첫 줄에 "이 레포는 <제품>의 정본 spec이다." 추가 필요 (덮어쓰지 않음)` });
  }

  if (safeLstat(path.join(root, TEMPLATE_FILE))) actions.push({ kind: "exists", path: TEMPLATE_FILE, note: "머리말 템플릿 있음" });
  else actions.push({ kind: "create", path: TEMPLATE_FILE, note: "머리말 템플릿", content: FRONTMATTER_TEMPLATE });

  const built = buildManifest(root);
  if (safeLstat(path.join(root, MANIFEST_FILE))) {
    actions.push({ kind: "exists", path: MANIFEST_FILE, note: "문서 목록 있음 (갱신은 knowledge manifest --apply)" });
  } else if (built.errors.length > 0) {
    actions.push({ kind: "manual", path: MANIFEST_FILE, note: `구조 오류 ${built.errors.length}건으로 목록 생성 보류 (knowledge check 참고)` });
  } else {
    actions.push({ kind: "create", path: MANIFEST_FILE, note: `문서 목록 (${built.manifest.documents.length}건)`, content: serializeManifest(built.manifest) });
  }
  return { root, actions, errors: [], warnings: built.warnings, coverage: built.coverage };
}

// 없는 파일만 만든다. 쓰기 전에 모든 대상의 부모 경로가 레포 안인지 먼저 확인한다(심볼릭 링크로 밖으로 나가면 전부 거부, 부분 쓰기 없음).
function nearestExisting(p) {
  let cur = p;
  while (!safeLstat(cur)) cur = path.dirname(cur);
  return fs.realpathSync(cur);
}

export function applyInit(plan) {
  const realRoot = fs.realpathSync(plan.root);
  const creates = plan.actions.filter(a => a.kind === "create");
  for (const a of creates) {
    const real = nearestExisting(path.dirname(path.join(plan.root, a.path)));
    if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error(`refusing to write outside repository: ${a.path}`);
    }
  }
  const written = [];
  for (const a of creates) {
    const target = path.join(plan.root, a.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.writeFileSync(target, a.content, { encoding: "utf8", flag: "wx" });
      written.push(a.path);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  return written;
}

// ---------- check 보고 (RPL-348) ----------
// 목록에 안 올라간 문서를 사람이 보게 한다. 병합은 막지 않는다(Owner 결정 2026-12-08 "A안 알려만 주기").
const UNLISTED_LABEL = Object.freeze({
  unlisted_no_id: "id 없음·기록 칸 밖",
  index_readme: "기록 칸 README",
  internal: "internal",
  ignored: "gitignore",
  invalid_id: "id 형식 불일치",
});
const TEXT_LIST_LIMIT = 20;
const ANNOTATION_LIMIT = 50;
// 목록 문제 경로로 보고 목록·요약·annotation 에 싣는 사유(경고 항목과 별도).
const PROBLEM_REASONS = new Set(["unlisted_no_id", "invalid_id"]);

// GitHub workflow command 이스케이프(메시지: % \r \n, 속성: 여기에 : , 추가).
export function ghEscapeMessage(s) {
  return String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
export function ghEscapeProperty(s) {
  return ghEscapeMessage(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

function unlistedSummaryText(c) {
  return UNLISTED_REASONS.map(r => `${UNLISTED_LABEL[r]} ${c[r] ?? 0}`).join(", ");
}

// 텍스트 출력: "목록에 없는 문서 N개 (사유별 수)" + id 없음·형식 불일치 경로(최대 20개).
export function printUnlisted(built, out) {
  const total = built.unlisted.length;
  out(`목록에 없는 문서 ${total}개 (${unlistedSummaryText(built.coverage.unlisted)})`);
  const problems = built.unlisted.filter(u => PROBLEM_REASONS.has(u.reason));
  for (const u of problems.slice(0, TEXT_LIST_LIMIT)) out(`  - ${u.path} (${UNLISTED_LABEL[u.reason]})`);
  if (problems.length > TEXT_LIST_LIMIT) out(`  외 ${problems.length - TEXT_LIST_LIMIT}개`);
}

function realOrResolved(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// GITHUB_WORKSPACE 기준 상대경로(슬래시). 워크스페이스 밖이거나 계산 불가면 null → file= 없이 낸다.
export function workspaceRelative(abs, env = process.env) {
  const ws = env.GITHUB_WORKSPACE;
  if (!ws) return null;
  const rel = path.relative(realOrResolved(ws), realOrResolved(abs));
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

// annotation 목록: 경고(warnItems 순서) + unlisted_no_id. invalid_id 는 이미 경고가 있어 중복하지 않는다.
export function annotationItems(built, target, env = process.env) {
  const items = [];
  for (const w of built.warnItems) {
    const msg = w.path && w.message.startsWith(`${w.path}: `) ? w.message.slice(w.path.length + 2) : w.message;
    items.push({ path: w.path, message: msg });
  }
  for (const u of built.unlisted) {
    if (u.reason === "unlisted_no_id") {
      items.push({ path: u.path, message: "목록에 없는 문서: id 없음·기록 칸 밖이라 knowledge 목록에서 빠진다 (머리말 id 추가 또는 기록 칸 이동)" });
    }
  }
  return items.map(it => ({
    file: it.path ? workspaceRelative(path.join(target, it.path), env) : null,
    message: it.message,
  }));
}

// GITHUB_ACTIONS=true 일 때만 annotation을 stdout에 낸다. 상한 초과분은 마지막 "외 N개" 1줄.
export function emitAnnotations(items, out) {
  for (const it of items.slice(0, ANNOTATION_LIMIT)) {
    const prop = it.file ? ` file=${ghEscapeProperty(it.file)}` : "";
    out(`::warning${prop}::${ghEscapeMessage(it.message)}`);
  }
  if (items.length > ANNOTATION_LIMIT) out(`외 ${items.length - ANNOTATION_LIMIT}개`);
}

// 실패해도 검사 결과에는 영향을 주지 않는다(쓰기 오류는 무시).
export function buildStepSummary(built, { pass, drift, target, env = process.env }) {
  const lines = [];
  lines.push(`## knowledge check: ${pass ? "PASS" : "FAIL"}`, "");
  lines.push("| 항목 | 값 |", "| --- | --- |");
  lines.push(`| 목록 수 | ${built.manifest.documents.length} |`);
  lines.push(`| 목록에 없는 문서 | ${built.unlisted.length} |`);
  lines.push(`| 경고 수 | ${built.warnings.length} |`);
  lines.push(`| 오류 수 | ${built.errors.length}${drift ? " (목록 drift 있음)" : ""} |`);
  lines.push("", `목록에 없는 문서 사유: ${unlistedSummaryText(built.coverage.unlisted)}`, "");
  const seen = new Map();
  for (const it of annotationItems(built, target, env)) {
    if (!it.file || seen.has(it.file)) continue;
    seen.set(it.file, it.message);
  }
  for (const u of built.unlisted) {
    if (!PROBLEM_REASONS.has(u.reason)) continue;
    const file = workspaceRelative(path.join(target, u.path), env) ?? u.path;
    if (!seen.has(file)) seen.set(file, UNLISTED_LABEL[u.reason]);
  }
  if (seen.size) {
    lines.push("상위 경로 (최대 20개):");
    for (const [file, msg] of [...seen].slice(0, TEXT_LIST_LIMIT)) {
      lines.push(`- \`${file.replace(/`/g, "")}\`: ${String(msg).replace(/\|/g, "\\|").replace(/\r?\n/g, " ")}`);
    }
    if (seen.size > TEXT_LIST_LIMIT) lines.push(`- 외 ${seen.size - TEXT_LIST_LIMIT}개`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function appendStepSummary(text, env = process.env) {
  const file = env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  try {
    fs.appendFileSync(file, text, "utf8");
  } catch {
    // 요약 쓰기 실패는 검사 결과에 영향이 없다.
  }
}

// ---------- CLI ----------

const USAGE = [
  "usage: ohmyai knowledge init <docs-repo> [--apply]       4칸 구조 계획 (기본 dry-run). --apply: 없는 파일만 생성",
  "       ohmyai knowledge resolve [--topic \"text\"] [--repos a,b] [--format json|text]   작업 주제의 현재 유효 docs 문서 선택 (ADR-0009)",
  "       ohmyai knowledge manifest <docs-repo> [--apply]   문서 목록 JSON 출력. --apply: knowledge-manifest.json 쓰기",
  "       ohmyai knowledge check <docs-repo>                목록이 원본과 다르거나 구조 오류면 exit 1",
];

export function runKnowledge(args, { out, err, cwd = process.cwd() }) {
  const [sub, ...rest] = args;
  // RPL-319: resolve 는 docs 레포 positional 이 없고 설정 파일의 레포 목록을 읽는다. 로직은 knowledge-resolve.mjs.
  if (sub === "resolve") return runKnowledgeResolve(rest, { out, err, cwd });
  let apply = false;
  const positional = [];
  for (const a of rest) {
    if (a === "--apply") apply = true;
    else if (a.startsWith("-")) {
      err(`unknown argument: ${a}`);
      USAGE.forEach(l => out(l));
      return 2;
    } else positional.push(a);
  }
  if (!["init", "manifest", "check"].includes(sub) || positional.length !== 1 || (sub === "check" && apply)) {
    if (sub && !["init", "manifest", "check", "resolve", "help", "--help", "-h"].includes(sub)) err(`unknown knowledge command: ${sub}`);
    USAGE.forEach(l => out(l));
    return sub === "help" || sub === "--help" || sub === "-h" ? 0 : 2;
  }
  const target = path.resolve(cwd, positional[0]);
  if (!safeLstat(target)?.isDirectory()) {
    err(`not a directory: ${positional[0]}`);
    return 2;
  }

  if (sub === "init") {
    const plan = planInit(target);
    for (const w of plan.warnings) err(`warning: ${w}`);
    out(`knowledge init ${apply ? "(apply)" : "(dry-run)"}: ${target}`);
    for (const a of plan.actions) out(`  ${a.kind.padEnd(6)} ${a.path}  — ${a.note}`);
    out(coverageLine(plan.coverage));
    if (!apply) {
      const n = plan.actions.filter(a => a.kind === "create").length;
      out(n ? `dry-run: ${n}개 파일 생성 예정. 쓰려면 --apply` : "변경 없음");
      return 0;
    }
    let written;
    try {
      written = applyInit(plan);
    } catch (e) {
      err(`error: ${e.message}`);
      return 1;
    }
    out(written.length ? `written: ${written.length}개` : "변경 없음");
    return 0;
  }

  const built = buildManifest(target);
  for (const w of built.warnings) err(`warning: ${w}`);
  for (const e of built.errors) err(`error: ${e}`);
  const json = serializeManifest(built.manifest);
  const manifestPath = path.join(target, MANIFEST_FILE);

  if (sub === "manifest") {
    if (built.errors.length > 0) {
      err(`${built.errors.length} structural error(s); manifest not written`);
      err(coverageLine(built.coverage));
      return 1;
    }
    if (!apply) {
      process.stdout.write(json);
      err(coverageLine(built.coverage));
      return 0;
    }
    const prev = safeLstat(manifestPath);
    if (prev && !prev.isFile()) {
      err(`refusing to write: ${MANIFEST_FILE} is not a regular file`);
      return 1;
    }
    const same = prev && fs.readFileSync(manifestPath, "utf8") === json;
    if (!same) fs.writeFileSync(manifestPath, json, "utf8");
    out(same ? `${MANIFEST_FILE}: 변경 없음` : `${MANIFEST_FILE}: written (${built.manifest.documents.length}건)`);
    out(coverageLine(built.coverage));
    return 0;
  }

  // check
  out(coverageLine(built.coverage));
  let fail = built.errors.length > 0;
  let drift = false;
  const cur = safeLstat(manifestPath)?.isFile() ? fs.readFileSync(manifestPath, "utf8") : null;
  if (cur === null) {
    err(`drift: ${MANIFEST_FILE} missing (run: ohmyai knowledge manifest <docs-repo> --apply)`);
    fail = true;
    drift = true;
  } else if (cur !== json) {
    err(`drift: ${MANIFEST_FILE} differs from sources (run: ohmyai knowledge manifest <docs-repo> --apply)`);
    fail = true;
    drift = true;
  }
  printUnlisted(built, out);
  if (process.env.GITHUB_ACTIONS === "true") emitAnnotations(annotationItems(built, target), out);
  appendStepSummary(buildStepSummary(built, { pass: !fail, drift, target }));
  out(fail ? "knowledge check: FAIL" : "knowledge check: PASS");
  return fail ? 1 : 0;
}
