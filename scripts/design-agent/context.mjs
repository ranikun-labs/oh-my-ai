// 디자인 전용: 제품 정본·색·지식·과거 사례를 고정 SHA에서 읽어 AI 입력을 만든다.
// 범용 후보: 고정 SHA 읽기, 구역 자르기, 출처 기록, 저장소 변경 감지.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const sha256 = value => createHash("sha256").update(value).digest("hex");

/** 제작 전에 멈춰야 하는 조건. 사람이 고칠 수 있게 무엇이 빠졌는지 적는다. */
export class BlockedError extends Error {
  constructor(code, message) { super(message); this.name = "BlockedError"; this.code = code; }
}
const block = (code, message) => { throw new BlockedError(code, message); };

const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
export function git(repo, args, { encoding = "utf8" } = {}) {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
    env: { ...GIT_ENV, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
}

// 평가 상한은 실측한 평가 비용의 1.5배쯤이다. 제작, 평가, 수정 1회, 재평가를 모두 상한까지 써도 총액 안에 든다.
const DEFAULT_LIMITS = {
  contextChars: 120000, totalUsd: 4, produceUsd: 1.5, reviseUsd: 1, evaluateUsd: 0.7, timeoutSec: 900, totalTimeoutSec: 3600,
  measureTimeoutSec: 300, maxOutputTokens: 64000,
};
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const strings = value => Array.isArray(value) && value.length > 0 && value.every(item => typeof item === "string" && item !== "");
const has = (object, key) => isObject(object) && Object.hasOwn(object, key) && isObject(object[key]);
const ID = /^[A-Za-z0-9_-]{1,40}$/;

/** 저장소가 놓인 위치가 다른 환경에서도 같은 설정을 쓰게 한다. 모든 절대 경로 repo를 <루트>/<폴더 이름>으로 바꾼다. */
function relocateRepos(config, root) {
  if (!path.isAbsolute(root)) block("repos_root_invalid", "OH_MY_AI_DESIGN_REPOS_ROOT는 절대 경로여야 합니다.");
  const origin = new Map();
  const visit = value => {
    if (value === null || typeof value !== "object") return;
    // 상대 경로는 그대로 두어 기존 검사가 거절하게 한다.
    if (typeof value.repo === "string" && path.isAbsolute(value.repo)) {
      const from = path.resolve(value.repo), name = path.basename(from);
      if (name === "" || (origin.get(name) ?? from) !== from) block("repos_root_invalid", `폴더 이름이 없거나 같은 이름의 저장소가 둘 이상입니다: ${name}`);
      origin.set(name, from);
      value.repo = path.join(path.resolve(root), name);
    }
    Object.values(value).forEach(visit);
  };
  visit(config);
}

export function loadConfig(file, reposRoot = process.env.OH_MY_AI_DESIGN_REPOS_ROOT) {
  if (!file) block("config_missing", "비공개 설정 파일(--config)이 없습니다.");
  let bytes, config;
  try { bytes = fs.readFileSync(file); } catch { block("config_missing", "비공개 설정 파일을 읽을 수 없습니다."); }
  try { config = JSON.parse(bytes.toString("utf8")); } catch { block("config_invalid", "비공개 설정 파일이 올바른 JSON이 아닙니다."); }
  if (!isObject(config) || config.schema !== 1) block("config_invalid", "설정의 schema는 1이어야 합니다.");
  if (!has(config, "designSystem") || typeof config.designSystem.repo !== "string") block("config_invalid", "designSystem.repo가 없습니다.");
  if (!has(config, "products")) block("config_invalid", "products가 없습니다.");
  const limits = { ...DEFAULT_LIMITS, ...(config.limits ?? {}) };
  // 수정 상한을 따로 적지 않았으면 제작 상한을 넘기지 않는다.
  if (config.limits?.reviseUsd === undefined && limits.produceUsd < limits.reviseUsd) limits.reviseUsd = limits.produceUsd;
  for (const [key, value] of Object.entries(limits)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) block("config_invalid", `limits.${key}는 0보다 큰 수여야 합니다.`);
  }
  if (reposRoot) relocateRepos(config, reposRoot);
  return { ...config, limits, repos_root: reposRoot || null, sha256: sha256(bytes) };
}

export function selectProduct(config, productId, screenId) {
  if (!has(config.products, productId)) block("product_missing", `설정에 제품 항목이 없습니다: ${productId}`);
  const product = config.products[productId];
  if (!has(product, "name") || !strings(product.name.expected)) block("name_missing", "제품 이름(name.expected)이 없습니다.");
  if (!has(product, "nameSource") || typeof product.nameSource.contains !== "string" || product.nameSource.contains === "") {
    block("name_missing", "제품 이름의 출처(nameSource)가 없습니다.");
  }
  if (!product.name.expected.some(name => product.nameSource.contains.includes(name))) {
    block("name_missing", "nameSource.contains에 name.expected의 이름이 들어 있지 않습니다.");
  }
  for (const [key, code] of [["colors", "colors_missing"], ["nav", "nav_missing"], ["policy", "policy_missing"]]) {
    if (!Array.isArray(product[key]) || product[key].length === 0) block(code, `제품 정본 경로(${key})가 없습니다.`);
  }
  if (!strings(product.modes) || !product.modes.every(mode => ["light", "dark"].includes(mode))) {
    block("config_invalid", "modes는 light, dark 중 하나 이상이어야 합니다.");
  }
  if (!has(product.screens, screenId)) block("screen_missing", `설정에 화면이 없습니다: ${screenId}. 1차는 기존 화면만 다룹니다.`);
  const screen = product.screens[screenId];
  if (!Array.isArray(screen.sources) || screen.sources.length === 0) block("screen_missing", "화면의 정본 경로(sources)가 없습니다.");
  const states = screen.states ?? ["default"];
  if (!strings(states) || !states.every(state => ID.test(state))) block("config_invalid", "states 형식이 올바르지 않습니다.");
  if (screen.dataScreen === true && !strings(screen.states)) block("config_invalid", "데이터 화면은 states가 필요합니다.");
  return { product, screen: { ...screen, states: [...new Set(states)] } };
}

const REQUIRED_ID = /^[A-Za-z0-9._-]{1,80}$/;

/** 화면에 있어야 하는 문구·조작 목록(선택). 원본 파일에 그 문구가 그대로 없으면 낡은 목록이므로 AI를 부르기 전에 멈춘다. */
function readRequired(screen, bundle) {
  const items = screen.required ?? [];
  if (!Array.isArray(items)) block("config_invalid", "required는 목록이어야 합니다.");
  const byId = new Map(), seen = new Set();
  return items.map(item => {
    if (!isObject(item) || !REQUIRED_ID.test(item.id ?? "") || !["text", "action"].includes(item.kind)
      || typeof item.text !== "string" || item.text.replace(/\{\{[^{}]*\}\}/g, "").trim() === "" || item.text.length > 500) block("config_invalid", "required 항목에는 id, state, kind(text|action), text, source가 필요합니다.");
    if (!screen.states.includes(item.state)) block("config_invalid", `required ${item.id}의 state가 화면 states에 없습니다.`);
    const first = byId.get(item.id) ?? item;
    if (seen.has(`${item.id}\0${item.state}`) || first.kind !== item.kind || first.text !== item.text) block("config_invalid", `required id가 겹칩니다: ${item.id}`);
    byId.set(item.id, first);
    seen.add(`${item.id}\0${item.state}`);
    if (!bundle.add("required", item.source, { inject: false }).text.includes(item.text)) {
      block("required_text_stale", `필수 문구 목록이 원본과 다릅니다: ${item.id}. 원본 파일을 확인해 목록을 고치세요.`);
    }
    return { id: item.id, state: item.state, kind: item.kind, text: item.text };
  });
}

/** 고정 SHA 읽기. 같은 저장소의 같은 ref는 실행 동안 한 번만 푼다. */
export function createSourceReader(config) {
  const refs = new Map();
  const files = new Map();
  const locate = (source, kind) => {
    if (!isObject(source) || typeof source.path !== "string" || source.path === "") block("source_invalid", `${kind}: 출처에 path가 없습니다.`);
    const own = source.repo === "design-system";
    const repo = own ? config.designSystem.repo : source.repo;
    const ref = source.ref ?? (own ? config.designSystem.ref : undefined) ?? "HEAD";
    if (typeof repo !== "string" || !path.isAbsolute(repo)) block("source_invalid", `${kind}: repo는 절대 경로여야 합니다.`);
    if (path.isAbsolute(source.path) || source.path.split("/").includes("..")) block("source_invalid", `${kind}: path는 저장소 안 상대 경로여야 합니다.`);
    return { repo, ref };
  };
  const pin = (repo, ref) => {
    const key = `${repo}\0${ref}`;
    if (!refs.has(key)) {
      let sha;
      try { sha = git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]).trim(); } catch { sha = ""; }
      if (!/^[0-9a-f]{40,64}$/.test(sha)) block("source_unreadable", `저장소 버전을 읽을 수 없습니다: ${path.basename(repo)} ${ref}`);
      refs.set(key, sha);
    }
    return refs.get(key);
  };
  return {
    pin,
    read(source, kind) {
      const { repo, ref } = locate(source, kind);
      const sha = pin(repo, ref);
      const key = `${repo}\0${sha}\0${source.path}`;
      if (!files.has(key)) {
        let text;
        try {
          // 폴더·심볼릭 링크는 정본 파일로 보지 않는다.
          const row = git(repo, ["--literal-pathspecs", "ls-tree", "-z", sha, "--", source.path]);
          if (!/^100(644|755) blob /.test(row)) throw new Error("not a regular file");
          text = git(repo, ["cat-file", "blob", `${sha}:${source.path}`]);
        } catch { block("source_unreadable", `${kind}: 정본 파일을 읽을 수 없습니다: ${path.basename(repo)}:${source.path}`); }
        files.set(key, text);
      }
      // 제품 자료가 비었을 때 멈출지 한계로 남길지는 collectContext가 종류별로 정한다.
      if (!PRODUCT_KINDS.includes(kind) && files.get(key).trim() === "") block("source_unreadable", `${kind}: 정본 파일이 비어 있습니다: ${source.path}`);
      return { key, repo, ref, sha, path: source.path, text: files.get(key) };
    },
  };
}

const linesOf = text => text.split(/\r?\n/);

/** 시작 줄부터 그 뒤 처음 나오는 끝 줄까지(끝 줄 포함). 애매하면 잘못 자른 자료로 진행하지 않고 멈춘다. */
function cutSections(file, sections, kind) {
  const lines = linesOf(file.text);
  if (!Array.isArray(sections) || sections.length === 0) block("section_invalid", `${kind}: sections가 비어 있습니다: ${file.path}`);
  return sections.map(section => {
    if (!isObject(section) || !strings([section.start, section.end])) block("section_invalid", `${kind}: 구역에는 start와 end가 필요합니다: ${file.path}`);
    const starts = lines.flatMap((line, index) => (line === section.start ? [index] : []));
    if (starts.length !== 1) block("section_invalid", `${kind}: 시작 줄이 ${starts.length}번 나옵니다(1번이어야 함): ${file.path} "${section.start.trim().slice(0, 60)}"`);
    const end = lines.indexOf(section.end, starts[0] + 1);
    if (end === -1) block("section_invalid", `${kind}: 끝 줄을 찾지 못했습니다: ${file.path} "${section.end.trim().slice(0, 60)}"`);
    return [starts[0], end];
  });
}

function mergeRanges(ranges) {
  const merged = [];
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** 같은 파일은 한 번만 넣는다. 전체를 넣는 용도가 하나라도 있으면 전체 하나, 아니면 구역의 합집합이다. */
export function createBundle(reader) {
  const documents = new Map();
  const uses = [];
  return {
    add(kind, source, { inject = true, ranges = null } = {}) {
      const file = reader.read(source, kind);
      const use = { kind, file, injected: inject, note: typeof source.note === "string" ? source.note.slice(0, 100) : null, ranges: null };
      if (inject) {
        use.ranges = ranges ?? (source.sections === undefined ? null : cutSections(file, source.sections, kind));
        const doc = documents.get(file.key) ?? { file, kinds: new Set(), notes: new Set(), ranges: [] };
        doc.kinds.add(kind);
        if (use.note) doc.notes.add(use.note);
        doc.ranges = use.ranges === null || doc.ranges === null ? null : [...doc.ranges, ...use.ranges];
        documents.set(file.key, doc);
      }
      uses.push(use);
      return file;
    },
    documents(kinds = null) {
      return [...documents.values()].filter(doc => !kinds || [...doc.kinds].some(kind => kinds.includes(kind))).map(({ file, kinds: own, notes, ranges }) => ({
        kinds: [...own], notes: [...notes], label: `${path.basename(file.repo)}:${file.path}`, partial: ranges !== null,
        text: ranges === null ? file.text
          : mergeRanges(ranges).map(([start, end]) => linesOf(file.text).slice(start, end + 1).join("\n")).join("\n…(생략)…\n"),
      }));
    },
    provenance() {
      return uses.map(({ kind, file, injected, note, ranges }) => ({
        kind, repo: file.repo, ref: file.ref, sha: file.sha, path: file.path, sha256: sha256(file.text), injected, origin: "repo",
        ...(note ? { note } : {}),
        ...(ranges ? {
          sections: ranges.map(([start, end]) => ({ lines: [start + 1, end + 1], sha256: sha256(linesOf(file.text).slice(start, end + 1).join("\n")) })),
          whole_file_injected: documents.get(file.key).ranges === null,
        } : {}),
      }));
    },
  };
}

// ---- 색: CSS 변수에서 모드별 이름=값 표만 뽑는다 ----

function cssDeclarations(css) {
  const stack = [];
  const found = [];
  let buffer = "", quote = null, depth = 0;
  const flush = () => {
    const match = buffer.match(/^\s*(--[\w-]+)\s*:\s*([\s\S]*?)\s*$/);
    if (match && stack.length > 0) found.push({ scope: [...stack], name: match[1], value: match[2].replace(/\s*!important$/, "").replace(/\s+/g, " ") });
    buffer = "";
  };
  for (const char of css.replace(/\/\*[\s\S]*?\*\//g, "")) {
    if (quote) { buffer += char; if (char === quote) quote = null; continue; }
    if (char === '"' || char === "'") quote = char;
    if (char === "(") depth += 1;
    if (char === ")") depth = Math.max(0, depth - 1);
    if (quote || depth > 0 || !"{};".includes(char)) { buffer += char; continue; }
    if (char === "{") { stack.push(buffer.trim().replace(/\s+/g, " ")); buffer = ""; }
    else { flush(); if (char === "}") stack.pop(); }
  }
  return found;
}

function inScope(scope, selectors) {
  const conditional = scope.slice(0, -1).filter(prelude => /^@(media|supports|container)\b/.test(prelude));
  // 조건 블록 안의 값은 설정이 그 조건을 직접 적었을 때만 쓴다.
  if (conditional.length > 0) return conditional.every(prelude => selectors.includes(prelude));
  const own = scope.at(-1);
  return selectors.includes(own) || own.split(",").some(part => selectors.includes(part.trim()));
}

/** var() 별칭을 끝까지 푼다. 없는 이름·순환이면 null이다. */
function resolveVars(value, raw, seen = new Set()) {
  let out = value;
  for (let guard = 0; guard < 50; guard += 1) {
    const at = out.indexOf("var(");
    if (at === -1) return out;
    let depth = 0, end = -1;
    for (let i = at + 3; i < out.length && end === -1; i += 1) {
      if (out[i] === "(") depth += 1;
      if (out[i] === ")") { depth -= 1; if (depth === 0) end = i; }
    }
    const [, name, , fallback] = (end === -1 ? "" : out.slice(at + 4, end)).match(/^\s*(--[\w-]+)\s*(,\s*([\s\S]*))?$/) ?? [];
    if (!name) return null;
    let next = raw.has(name) && !seen.has(name) ? resolveVars(raw.get(name), raw, new Set([...seen, name])) : null;
    if (next === null && fallback !== undefined) next = resolveVars(fallback, raw, seen);
    if (next === null) return null;
    out = out.slice(0, at) + next + out.slice(end + 1);
  }
  return null;
}

const COLOR = /^(#[0-9a-f]{3,8}|(rgba?|hsla?|hwb|oklch|oklab|lch|lab|color|color-mix)\([^()]*(\([^()]*\)[^()]*)*\)|transparent|white|black)$/i;
const hasAlpha = value => /^#([0-9a-f]{4}|[0-9a-f]{8})$/i.test(value) || /\/\s*[\d.]+%?\s*\)$/.test(value)
  || /^(rgba|hsla)\((\s*[^,]+,){3}/i.test(value) || value === "transparent";

export function extractColors(files) {
  const raw = { light: new Map(), dark: new Map() };
  for (const { text, light = [], dark = [] } of files) {
    const declarations = cssDeclarations(text);
    for (const [mode, selectors] of [["light", light], ["dark", dark]]) {
      const wanted = selectors.map(item => item.replace(/\s+/g, " "));
      // 같은 선택자가 여러 번 나오면 모두 합치고 뒤에 나온 값이 우선한다.
      for (const { scope, name, value } of declarations) if (inScope(scope, wanted)) raw[mode].set(name, value);
    }
  }
  const table = { light: {}, dark: {}, alpha: { light: [], dark: [] }, unresolved: [], darkOwn: 0 };
  for (const mode of ["light", "dark"]) {
    if (raw[mode].size === 0) continue;
    // 어두운 화면은 밝은 값을 물려받고 자기 값으로 덮는다.
    const source = mode === "dark" ? new Map([...raw.light, ...raw.dark]) : raw.light;
    for (const [name, value] of source) {
      const resolved = resolveVars(value, source);
      if (resolved === null) { table.unresolved.push({ mode, name, reason: "alias_unresolved" }); continue; }
      if (!COLOR.test(resolved)) {
        if (/^[\d.]+(deg)?[ ,]+[\d.]+%?[ ,]+[\d.]+%?$/.test(resolved)) table.unresolved.push({ mode, name, reason: "channel_values_only" });
        continue;
      }
      table[mode][name] = resolved;
      if (mode === "dark" && raw.dark.has(name)) table.darkOwn += 1;
      if (hasAlpha(resolved)) table.alpha[mode].push(name);
    }
  }
  return table;
}

export const colorTable = (colors, modes) => modes.map(mode => `[${mode}]\n${Object.entries(colors[mode])
  .map(([name, value]) => `${name}=${value}`).join("\n")}`).join("\n");

// ---- 과거 사례: 같은 제품 또는 공통 행에서 요청·화면과 겹치는 최대 2건 ----

export function parseCaseIndex(markdown) {
  const rows = linesOf(markdown).filter(line => /^\s*\|.*\|\s*$/.test(line))
    .map(line => line.trim().slice(1, -1).split("|").map(cell => cell.trim()));
  const head = rows.findIndex(row => row.includes("사례") && row.includes("제품"));
  if (head === -1) return null;
  const column = name => rows[head].findIndex(cell => cell.includes(name));
  const [file, product, tags, verified] = [column("사례"), column("제품"), column("태그"), column("검증")];
  return rows.slice(head + 1).flatMap(row => {
    const link = row[file]?.match(/\]\(([^)\s]+\.md)\)/)?.[1];
    return link && row.length === rows[head].length
      ? [{ file: link, product: row[product], tags: tags === -1 ? "" : row[tags], verification: verified === -1 ? "" : row[verified] }] : [];
  });
}

export function pickCases(rows, { productNames, text }) {
  const names = productNames.map(name => name.toLowerCase());
  const haystack = text.toLowerCase();
  const rejected = [], scored = [];
  for (const row of rows) {
    const owners = [row.product, ...row.product.split(/[,·/]/)].map(value => value.trim().toLowerCase());
    const common = owners.some(owner => ["공통", "전체", "common"].includes(owner));
    if (!common && !owners.some(owner => names.includes(owner))) { rejected.push({ file: row.file, reason: "other_product" }); continue; }
    const matched = row.tags.split(",").map(tag => tag.trim()).filter(Boolean)
      // 흔한 낱말 하나가 겹친 것은 관련으로 보지 않는다. 태그의 낱말이 모두 나와야 한다.
      .filter(tag => tag.toLowerCase().split(/[\s()·/]+/).filter(Boolean).every(word => haystack.includes(word)));
    if (matched.length === 0) { rejected.push({ file: row.file, reason: "no_overlap" }); continue; }
    scored.push({ file: row.file, scope: common ? "common" : "same_product", matched, verification: row.verification });
  }
  scored.sort((a, b) => b.matched.length - a.matched.length);
  return { selected: scored.slice(0, 2), rejected: [...rejected, ...scored.slice(2).map(({ file }) => ({ file, reason: "over_limit" }))] };
}

// ---- 단계 함수 ----

export const PRODUCT_KINDS = ["nav", "shell", "policy", "strategy", "screen"];
// 이 실행기는 등록된 기존 화면만 다룬다. 없으면 만들 수 없는 제품 계약은 멈추고, 판단이 약해지는 자료는 "한계 있음"으로 남긴다.
// 앱 틀은 화면 원본이나 메뉴에 이미 들어 있는 제품이 있어 멈추지 않는다.
const GAP_KINDS = { shell: "앱 틀", strategy: "제품 전략" };
const PROSE_KINDS = ["policy", "strategy"];

/** 글 문서에서 내용이 아닌 것: 머리말(---), 주석, 표의 머리글과 구분줄, 빈 표 줄, 제목, 구분선. */
const NOT_BODY = [
  /^\s*---[ \t]*\n(?:[\p{L}\p{N}_-]+:.*\n|[ \t].*\n)*---[ \t]*(?:\n|$)/u, /<!--[\s\S]*?-->/g, /^.*\|.*\n[ \t]*\|?(?:[ \t]*:?-+:?[ \t]*\|)+(?:[ \t]*:?-+:?[ \t]*)?$/gm, /^[ \t|]*\|[ \t|]*$/gm,
  /^ {0,3}#{1,6}(?:[ \t].*)?$/gm, /^[^\n]*\S[^\n]*\n(?:=+|-{3,})[ \t]*$/gm, /^[ \t]*(?:-{3,}|={3,}|\*{3,}|_{3,})[ \t]*$/gm,
];
const tidy = text => text.replace(/\uFEFF/g, "").replace(/\r\n/g, "\n");
/** 넣을 글에 내용이 있는지. 짧아도 내용이 있으면 있는 것이다. 코드는 공백만 본다. */
const hasBody = (text, kind) => (PROSE_KINDS.includes(kind) ? NOT_BODY.reduce((rest, pattern) => rest.replace(pattern, ""), tidy(text)) : text).trim() !== "";
/** 구역은 하나씩 본다. 코드 구역은 주석 표식만 있거나, 연 괄호와 닫는 줄 사이가 비었을 때만 빈 것이다. 시작·끝 줄 자체가 내용일 수 있다. */
const sectionHasBody = (lines, kind) => (PROSE_KINDS.includes(kind) ? hasBody(lines.join("\n"), kind)
  : /[\p{L}\p{N}]/u.test(lines.join("\n").replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "")) && !(/[{([][ \t]*$/.test(lines[0]) && lines.slice(1, -1).join("").trim() === ""));

const DOUBT = { none: "이번 요청에 영향이 없다고 했으나 인용한 말을 요청문에서 확인하지 못함", affected: "이번 요청에 필요한 자료임", unknown: "이번 요청에 필요한지 알 수 없음", unanswered: "이번 요청에 필요한지 평가 AI가 답하지 않아 확인하지 못함" };
/** 물은 자료마다 답 하나로 모은다. 겹치면 나쁜 쪽을 쓰고, 이유 없는 "영향 없음"과 빠진 답은 답하지 않은 것이다. */
export const collectGapAnswers = (rows, kinds) => kinds.map(kind => {
  const answers = rows.filter(row => row.id === kind && (row.verdict !== "none" || row.reason.trim() !== ""));
  const worst = ["affected", "unknown", "none"].map(verdict => answers.find(row => row.verdict === verdict)).find(Boolean);
  return { id: kind, verdict: worst?.verdict ?? "unanswered", quote: worst?.quote ?? "" };
});
/** 이번 요청에 필요 없다고 확인된 자료. 등록하지 않은 자료이고, 요청문 인용까지 맞아야 한다. */
export const contextCleared = (gap, answers) => gap.registered === false && Array.isArray(answers) && answers.some(item => item.id === gap.kind && item.verdict === "none" && item.verified === true);
export const contextDoubts = (gaps, answers) => gaps.filter(gap => !contextCleared(gap, answers))
  .map(({ kind, registered, reason }) => ({ kind, reason: registered ? reason : `${reason}. ${DOUBT[answers.find(item => item.id === kind)?.verdict] ?? DOUBT.unknown}` }));

export function collectContext({ config, reader, productId, screenId }) {
  const { product, screen } = selectProduct(config, productId, screenId);
  const bundle = createBundle(reader);
  // 이름 파일은 확인만 하고 AI 입력에 넣지 않는다. 색 파일은 본문 대신 뽑은 표만 넣는다.
  if (!bundle.add("name", product.nameSource, { inject: false }).text.includes(product.nameSource.contains)) {
    block("name_missing", "이름 정본 파일에서 제품 이름을 찾지 못했습니다.");
  }
  const colors = extractColors(product.colors.map(source => ({
    text: bundle.add("colors", source, { inject: false }).text, light: source.light, dark: source.dark,
  })));
  for (const mode of product.modes) {
    if (Object.keys(colors[mode]).length === 0 || (mode === "dark" && colors.darkOwn === 0)) block("colors_missing", `제품 색을 읽지 못했습니다: ${mode}`);
  }
  const missing = [], gaps = [];
  for (const kind of PRODUCT_KINDS) {
    const sources = kind === "screen" ? screen.sources : product[kind] ?? [];
    if (!Array.isArray(sources)) block("config_invalid", `${kind}는 목록이어야 합니다.`);
    if (sources.length === 0) missing.push(kind);
    const empty = sources.filter(source => {
      const file = bundle.add(kind, source);
      if (source.sections === undefined) return !hasBody(file.text, kind);
      return !cutSections(file, source.sections, kind).every(([start, end]) => sectionHasBody(linesOf(file.text).slice(start, end + 1), kind));
    }).map(source => source.path);
    if (!Object.hasOwn(GAP_KINDS, kind)) {
      if (empty.length > 0) block(`${kind}_missing`, `제품 자료(${kind})에 내용이 없습니다: ${empty.join(", ")}`);
    } else if (sources.length === 0 || empty.length > 0) {
      if (sources.length > 0 && empty.length === sources.length) missing.push(kind);
      // 등록했는데 빈 것은 필요하다고 정한 자료다. 등록하지 않은 것은 이번 요청에 필요한지 평가 AI에게 묻는다.
      gaps.push({ kind, registered: sources.length > 0, reason: `${GAP_KINDS[kind]} 자료가 ${empty.length > 0 ? `비어 있거나 빈 구역이 있음: ${empty.join(", ")}` : "설정에 없음"}` });
    }
  }
  return { productId, screenId, product, screen, colors, missing, gaps, bundle, required: readRequired(screen, bundle) };
}

// 강약과 브랜드 표현 강도를 정하는 절. 설정에 적지 않아도 design-system에서 읽는다. 문장은 정본에만 있고 여기에는 위치만 둔다.
export const EXPRESSION_KIND = "expression-rule";
const EXPRESSION_RULES = [
  { id: "expression-level", label: "화면 목적별 브랜드 표현 강도", path: "docs/rules/decoration.md", heading: "### 1.3 ", contains: "표현 강도" },
  { id: "emphasis", label: "강약 고르기", path: "docs/02-foundation.md", heading: "### 10.3 ", contains: "강약 고르기" },
];

/** 코드 블록 밖의 제목 줄만 찾는다. */
function headingsOf(lines) {
  let fence = null;
  return lines.flatMap((line, index) => {
    const mark = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) { if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && mark[2].trim() === "") fence = null; return []; }
    if (mark) { fence = mark[1]; return []; }
    const heading = line.match(/^(#{1,6})[ \t]/);
    return heading ? [{ index, level: heading[1].length, line }] : [];
  });
}

/** 두 절을 넣는다. 정본에 없거나 본문이 없거나 글자 수 상한을 넘으면 멈추지 않고 넣지 못한 이유를 남긴다. */
function addExpressionRules({ config, context, request }) {
  const { bundle } = context;
  return EXPRESSION_RULES.map(({ id, label, path: file, heading, contains }) => {
    const where = { id, label: `${label}(${file} §${heading.replace(/[# ]/g, "")})` };
    const absent = reason => ({ ...where, status: "NOT_RUN", reason });
    try {
      const source = { repo: "design-system", path: file };
      const { text } = bundle.add(EXPRESSION_KIND, source, { inject: false });
      const lines = linesOf(text), headings = headingsOf(lines);
      // 다음 같은 단계 이상의 제목 전까지가 그 절이다. 뒤에 제목이 없으면 문서 끝까지다.
      const endOf = from => headings.find(item => item.index > from.index && item.level <= from.level)?.index ?? lines.length;
      const top = headings.find(item => item.line.startsWith(heading));
      const own = top && headings.find(item => item.index >= top.index && item.index < endOf(top) && item.line.includes(contains));
      if (!own) return absent("정본에 이 절이 없음");
      if (!hasBody(lines.slice(own.index + 1, endOf(own)).join("\n"), "policy")) return absent("본문 없음");
      const ranges = [[top.index, endOf(top) - 1]], body = lines.slice(top.index, endOf(top)).join("\n");
      // 설정이 이미 넣은 글이면 글자 수는 늘지 않는다. 평가에도 보이도록 용도만 더한다.
      const already = bundle.documents().some(doc => doc.label === `${path.basename(config.designSystem.repo)}:${file}` && linesOf(doc.text).join("\n").includes(body));
      if (!already && measureInput({ context, request, limit: Infinity }).chars + body.length + 20 > config.limits.contextChars) return absent("글자 수 상한을 넘어 넣지 못함");
      bundle.add(EXPRESSION_KIND, source, { ranges });
      return { ...where, status: "PASS", reason: already ? "이미 자료에 있음" : null };
    } catch (error) {
      if (!(error instanceof BlockedError)) throw error;
      return absent("정본에서 읽지 못함");
    }
  });
}

// ---- 렌더 검토 관점: design Skill의 표를 그대로 읽어 평가에 쓴다 ----

const REVIEW_FILE = fileURLToPath(new URL("../../skills/design/references/evidence.md", import.meta.url));
/**
 * 관점, 질문, 결함 신호만 읽는다. 해결 방법은 제작이 정할 일이라 평가 입력에 넣지 않는다.
 * 표를 읽지 못하면 멈추지 않고 이유를 남긴다. 관점 이름과 문장은 Skill에만 있고 여기에는 위치만 둔다.
 */
export function readReviewLenses(file = REVIEW_FILE) {
  const where = { source: "skills/design/references/evidence.md" };
  try {
    const text = fs.readFileSync(file, "utf8"), lines = linesOf(text), cells = line => line.trim().slice(1, -1).split("|").map(cell => cell.trim());
    const head = lines.findIndex(line => /^\|/.test(line) && ["관점", "질문"].every(name => cells(line).includes(name)));
    if (head === -1) return { ...where, status: "NOT_RUN", reason: "관점 표를 찾지 못함", rows: [] };
    if (!/^\|(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*$/.test(lines[head + 1] ?? "")) return { ...where, status: "NOT_RUN", reason: "관점 표의 구분선이 없음", rows: [] };
    const names = cells(lines[head]), at = ["관점", "질문", "결함 신호"].map(name => names.findIndex(cell => cell.includes(name)));
    const end = lines.findIndex((line, index) => index > head && !/^\|/.test(line));
    // 빈 줄 없이 이어진 줄은 표의 행이 깨진 것일 수 있어, 일부만 읽고 전부라고 하지 않는다.
    if (end !== -1 && lines[end].trim() !== "") return { ...where, status: "NOT_RUN", reason: "관점 표 바로 뒤에 다른 줄이 이어짐", rows: [] };
    // 빈 줄로 끊긴 행도 이 표의 나머지일 수 있다. 제목이나 글이 먼저 나오면 다른 표다.
    if (end !== -1 && /^\s*\|/.test(lines.slice(end).find(line => line.trim() !== "") ?? "")) return { ...where, status: "NOT_RUN", reason: "관점 표가 빈 줄로 끊김", rows: [] };
    const rows = lines.slice(head + 2, end === -1 ? lines.length : end).map(cells);
    if (at.includes(-1) || rows.length === 0 || rows.some(row => row.length !== names.length || at.some(index => row[index] === ""))) return { ...where, status: "NOT_RUN", reason: "관점 표의 형식이 다름", rows: [] };
    return { ...where, status: "PASS", reason: null, sha256: sha256(text), rows: rows.map(row => at.map(index => row[index])) };
  } catch { return { ...where, status: "NOT_RUN", reason: "파일을 읽지 못함", rows: [] }; }
}

export function collectKnowledge({ config, context, request }) {
  const { bundle } = context;
  const before = bundle.documents().length;
  const screenText = bundle.documents(["screen"]).map(doc => doc.text).join("\n");
  for (const source of config.designRefs ?? []) bundle.add("design-rule", source);
  for (const source of config.skillRefs ?? []) bundle.add("skill", source);
  let experience = { status: "SKIPPED", reason: "case_index_not_configured", selected: [], rejected: [] };
  if (config.caseIndex) {
    try {
      const index = bundle.add("case-index", config.caseIndex, { inject: false });
      const rows = parseCaseIndex(index.text);
      if (rows === null) experience = { ...experience, status: "NOT_RUN", reason: "case_index_format_unknown" };
      else {
        const picked = pickCases(rows, {
          productNames: [context.productId, ...context.product.name.expected, ...(context.product.caseNames ?? [])],
          text: `${request}\n${context.screenId}\n${screenText}`,
        });
        for (const item of picked.selected) {
          const file = bundle.add("case", { repo: config.caseIndex.repo, ref: config.caseIndex.ref, path: path.posix.join(path.posix.dirname(config.caseIndex.path), item.file) });
          Object.assign(item, { path: file.path, sha: file.sha, sha256: sha256(file.text) });
        }
        const found = picked.selected.length > 0;
        experience = { status: found ? "PASS" : "SKIPPED", reason: found ? null : "no_matching_case", ...picked };
      }
    } catch (error) {
      if (!(error instanceof BlockedError)) throw error;
      // 사례는 참고 자료라 못 읽어도 제작을 막지 않는다. 대신 "사례 없음"으로 적지도 않는다.
      experience = { status: "NOT_RUN", reason: error.code, selected: [], rejected: [] };
    }
  }
  context.expression = addExpressionRules({ config, context, request });
  return { experience, expression: context.expression, added: bundle.documents().length - before };
}

/** 넣는 자료의 전체 글자 수. 상한을 넘으면 몰래 자르지 않고 멈춘다. */
export function measureInput({ context, request, limit }) {
  const documents = context.bundle.documents();
  const colorChars = colorTable(context.colors, context.product.modes).length;
  const chars = documents.reduce((sum, doc) => sum + doc.text.length, 0) + colorChars + request.length;
  const detail = { chars, limit, files: [{ label: "(색 표)", chars: colorChars }, ...documents.map(doc => ({ label: doc.label, kinds: doc.kinds, partial: doc.partial, chars: doc.text.length }))] };
  if (chars > limit) throw Object.assign(new BlockedError("context_too_large", `넣을 자료가 ${chars}자로 상한 ${limit}자를 넘습니다.`), { detail });
  return detail;
}

// ---- 제품 저장소가 바뀌지 않았는지 ----

export function productRepos(config, productId) {
  const repos = new Set();
  const visit = value => {
    if (value === null || typeof value !== "object") return;
    if (typeof value.repo === "string" && path.isAbsolute(value.repo) && value.repo !== config.designSystem.repo) repos.add(value.repo);
    Object.values(value).forEach(visit);
  };
  visit(config.products[productId]);
  return [...repos];
}

export function snapshotRepos(repos) {
  return repos.map(repo => {
    try {
      return {
        repo, head: git(repo, ["rev-parse", "HEAD"]).trim(),
        status_sha256: sha256(git(repo, ["status", "--porcelain", "--untracked-files=all"])),
        diff_sha256: sha256(git(repo, ["diff", "--no-ext-diff", "--no-textconv", "HEAD"])),
      };
    } catch { return block("source_unreadable", `제품 저장소 상태를 읽을 수 없습니다: ${path.basename(repo)}`); }
  });
}
