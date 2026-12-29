// 디자인 전용: 제품 정본·색·지식·과거 사례를 고정 SHA에서 읽어 AI 입력을 만든다.
// 범용 후보: 고정 SHA 읽기, 구역 자르기, 출처 기록, 저장소 변경 감지.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ExternalError, checkExternalSettings, loadExternal } from "./external.mjs";
import { classOf, commonItems, commonStatus, contractBlock, dataBlock, dataPlan, hasField, readDataFields, readStateMeanings } from "./content.mjs";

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
function readRequired(product, screen, bundle) {
  if (screen.required !== undefined && !Array.isArray(screen.required)) block("config_invalid", "required는 목록이어야 합니다.");
  const shared = commonItems(product, screen);
  return { shared, items: [...readItems(screen.required ?? [], screen, bundle, "screen"), ...readItems(shared.items, screen, bundle, "common")] };
}

function readItems(items, screen, bundle, origin) {
  const byId = new Map(), seen = new Set();
  return items.map(item => {
    if (!isObject(item) || !REQUIRED_ID.test(item.id ?? "") || !["text", "action"].includes(item.kind)
      || typeof item.text !== "string" || item.text.replace(/\{\{[^{}]*\}\}/g, "").trim() === "" || item.text.length > 500) block("config_invalid", "required 항목에는 id, state, kind(text|action), text, source가 필요합니다.");
    if (!screen.states.includes(item.state)) block("config_invalid", `required ${item.id}의 state가 화면 states에 없습니다.`);
    const first = byId.get(item.id) ?? item;
    if (seen.has(`${item.id}\0${item.state}`) || first.kind !== item.kind || first.text !== item.text || first.class !== item.class) block("config_invalid", `required id가 겹칩니다: ${item.id}`);
    byId.set(item.id, first);
    seen.add(`${item.id}\0${item.state}`);
    if (!bundle.add("required", item.source, { inject: false }).text.includes(item.text)) {
      block("required_text_stale", `필수 문구 목록이 원본과 다릅니다: ${item.id}. 원본 파일을 확인해 목록을 고치세요.`);
    }
    // 선택 필드. 쓰지 않으면 이전과 완전히 같다. 실행되는 주소는 설정 단계에서 거절한다.
    if (item.href !== undefined && (item.kind !== "action" || typeof item.href !== "string" || item.href.trim() === "" || item.href.length > 500 || /^(javascript|data|vbscript):/i.test(item.href.replace(/[\u0000-\u0020\u007f-\u009f]/g, "")))) block("config_invalid", `required ${item.id}: href는 조작(action)에만, 실행되지 않는 주소 문자열로 적습니다.`);
    if (item.role !== undefined && (item.kind !== "text" || item.role !== "title")) block("config_invalid", `required ${item.id}: role은 문구(text)에만, "title"로 적습니다.`);
    // 문장이 바뀌어도 되는 문구(meaning·flexible)는 화면 제목일 수 없다. 제목 자리를 확인하려면 원문 그대로(exact)여야 한다.
    if (item.role === "title" && ["meaning", "flexible"].includes(item.class)) block("config_invalid", `required ${item.id}: 화면 제목(role: title)은 원문 그대로(exact)나 분류 없음인 문구에만 적습니다.`);
    return { id: origin === "common" ? `common:${item.id}` : item.id, state: item.state, kind: item.kind, text: item.text, class: classOf(item), origin, ...(item.href !== undefined ? { href: item.href } : {}), ...(item.role !== undefined ? { role: item.role } : {}) };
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
    /** 고정 SHA의 일반 파일 바이트. 없거나 심볼릭 링크·폴더면 null이다. 그림 전달용이라 실패를 던지지 않는다. */
    readBinary(source, kind) {
      const { repo, ref } = locate(source, kind);
      const sha = pin(repo, ref);
      try {
        const row = git(repo, ["--literal-pathspecs", "ls-tree", "-z", sha, "--", source.path]);
        if (!/^100(644|755) blob /.test(row)) return null;
        return git(repo, ["cat-file", "blob", `${sha}:${source.path}`], { encoding: null });
      } catch { return null; }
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

/** 같은 파일은 한 번만 넣는다. 전체를 넣는 용도가 하나라도 있으면 전체 하나, 아니면 구역의 합집합이다. seed는 fork만 쓴다. */
export function createBundle(reader, seed = null) {
  const documents = new Map([...seed?.documents ?? []].map(([key, doc]) => [key, { ...doc, kinds: new Set(doc.kinds), notes: new Set(doc.notes) }]));
  const uses = [...seed?.uses ?? []];
  return {
    /** 지금까지 넣은 자료를 그대로 가진 사본. 사본에 더한 자료는 원래 묶음에 들어가지 않는다. */
    fork: () => createBundle(reader, { documents, uses }),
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
    /** 이 파일에서 이 줄들 가운데 이미 넣은 것. 구역의 끝 줄이 다음 구역의 제목인 경우가 많아 제목과 빈 줄은 세지 않는다. */
    given(key, ranges) {
      const doc = documents.get(key);
      if (!doc) return false;
      const inside = (list, index) => list === null || list.some(([start, end]) => index >= start && index <= end);
      return linesOf(doc.file.text).some((line, index) => line.trim() !== "" && !/^ {0,3}#{1,6}[ \t]/.test(line) && inside(ranges, index) && inside(doc.ranges, index));
    },
    /** 이 종류로 등록한 파일의 전체 글. 구역만 보낸 파일도 전체를 본다. */
    wholeTexts: kinds => [...new Set(uses.filter(use => kinds.includes(use.kind)).map(use => use.file.text))],
    documents(kinds = null) {
      const cut = (file, ranges) => (ranges === null ? file.text
        : mergeRanges(ranges).map(([start, end]) => linesOf(file.text).slice(start, end + 1).join("\n")).join("\n…(생략)…\n"));
      // 한 파일을 정책과 말투로 나누어 등록할 수 있다. 근거를 볼 때는 문서가 아니라 그 종류로 넣은 줄만 가른다.
      const textOf = file => wanted => {
        const own = uses.filter(use => use.injected && use.file.key === file.key && wanted(use.kind));
        return own.length === 0 ? "" : cut(file, own.some(use => use.ranges === null) ? null : own.flatMap(use => use.ranges));
      };
      return [...documents.values()].filter(doc => !kinds || [...doc.kinds].some(kind => kinds.includes(kind))).map(({ file, kinds: own, notes, ranges }) => ({
        kinds: [...own], notes: [...notes], label: `${path.basename(file.repo)}:${file.path}`, partial: ranges !== null,
        text: cut(file, ranges), textOf: textOf(file),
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
  const [file, product, tags, verified, screen, group] = [column("사례"), column("제품"), column("태그"), column("검증"), column("나온 화면"), column("분류")];
  return rows.slice(head + 1).flatMap(row => {
    const link = row[file]?.match(/\]\(([^)\s]+\.md)\)/)?.[1];
    return link && row.length === rows[head].length
      ? [{ file: link, product: row[product], tags: tags === -1 ? "" : row[tags], verification: verified === -1 ? "" : row[verified], screen: screen === -1 ? "" : row[screen], group: group === -1 ? "" : row[group] }] : [];
  });
}

const nameKey = value => value.toLowerCase().replace(/[\s`]+/g, "");

/**
 * 같은 제품과 공통 사례를 먼저 고른다. 자리가 남으면 다른 제품 사례를 원리로만 최대 1건 더한다.
 * defaults이면 같은 제품이 다른 화면에서 채택한 사례 하나는 태그가 맞지 않아도 준다. 태그가 둘 이상 맞는 사례가 이미 있으면 더하지 않는다.
 * 채택했는지는 분류(Use Case, Pattern)로, 다른 화면인지는 "나온 화면"으로만 안다. 둘 중 하나라도 적혀 있지 않으면 기본으로 주지 않는다.
 * 이번 화면에서 나온 사례는 답을 미리 보여 주는 것이라 뺀다. screens는 이번 화면을 부르는 이름들이다.
 * blind(미노출 시험)이면 어느 화면에서 나왔는지 모르는 같은 제품 사례도 뺀다. 맞는 것이 없으면 0건이다.
 */
export function pickCases(rows, { productNames, text, requestText = "", screens = [], blind = false, limit = 2, principles = true, defaults = false }) {
  const names = productNames.map(nameKey), here = screens.map(nameKey);
  const haystack = text.toLowerCase(), asked = requestText.toLowerCase();
  const rejected = [], scored = [], others = [], adopted = [];
  // 흔한 낱말 하나가 겹친 것은 관련으로 보지 않는다. 태그의 낱말이 모두 나와야 한다.
  // 한 글자 낱말이 든 태그("색 면 혼동")는 "화면"의 "면"에도 걸리므로, 괄호 앞까지의 구절이 붙어 나올 때만 맞은 것으로 본다.
  const tagIn = (tag, source) => {
    const words = tag.split(/[\s()·/]+/).filter(Boolean), phrase = tag.replace(/\([^)]*\)/g, " ").split(/[\s·/]+/).filter(Boolean);
    if (phrase.length === 0 || !words.some(word => /^\p{L}$/u.test(word))) return words.every(word => source.includes(word));
    return new RegExp(`(?<![\\p{L}\\p{N}])${phrase.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*")}${phrase.at(-1).length === 1 ? "(?![\\p{L}\\p{N}])" : ""}`, "u").test(source);
  };
  const tagsIn = (row, source) => [...new Set(row.tags.split(",").map(tag => tag.trim()).filter(Boolean))].filter(tag => tagIn(tag.toLowerCase(), source));
  for (const row of rows) {
    const owners = [row.product, ...row.product.split(/[,·/]/)].map(nameKey);
    const common = owners.some(owner => ["공통", "전체", "common"].includes(owner)), own = owners.some(owner => names.includes(owner));
    const origins = (row.screen ?? "").split(",").map(nameKey).filter(value => value !== "" && value !== "-");
    // "제품/화면"으로 적었으면 제품도 맞아야 한다. 화면 이름만 있으면 다른 제품의 같은 이름 화면과 섞지 않는다.
    const fromHere = origins.some(origin => { const cut = origin.indexOf("/"); return cut === -1 ? (own || common) && here.includes(origin) : names.includes(origin.slice(0, cut)) && here.includes(origin.slice(cut + 1)); });
    if (fromHere) { rejected.push({ file: row.file, reason: "same_screen_source" }); continue; }
    if (blind && (own || common) && origins.length === 0) { rejected.push({ file: row.file, reason: "source_screen_unknown" }); continue; }
    if (!common && !own) {
      const matched = tagsIn(row, asked);
      if (principles && matched.length >= 2) others.push({ file: row.file, scope: "other_product", matched, verification: row.verification });
      else rejected.push({ file: row.file, reason: "other_product" });
      continue;
    }
    const matched = tagsIn(row, haystack);
    if (own && origins.length > 0 && /^(?:use case|pattern)/i.test(row.group ?? "")) adopted.push({ file: row.file, scope: "same_product", matched, verification: row.verification, basis: "same_product_default" });
    if (matched.length === 0) { rejected.push({ file: row.file, reason: "no_overlap" }); continue; }
    scored.push({ file: row.file, scope: common ? "common" : "same_product", matched, verification: row.verification });
  }
  for (const item of [...scored, ...others]) item.basis = "tag_match";
  // 정렬은 순서를 지키므로 태그 수가 같으면 색인에 적힌 순서다.
  for (const list of [scored, others, adopted]) list.sort((a, b) => b.matched.length - a.matched.length);
  const selected = scored.slice(0, limit), usual = adopted[0];
  if (defaults && usual && selected.length < limit && ![...selected, ...others].some(item => item.matched.length >= 2) && !selected.some(item => item.file === usual.file)) {
    selected.push(usual);
    rejected.splice(rejected.findIndex(item => item.file === usual.file), 1);
  }
  const extra = others.slice(0, selected.length < limit ? 1 : 0);
  return { selected: [...selected, ...extra], rejected: [...rejected, ...[...scored.slice(limit), ...others.slice(extra.length)].map(({ file }) => ({ file, reason: "over_limit" }))] };
}

const PRINCIPLE_FIELDS = [/^사용자 문제/, /^추천 해결/, /^적용 조건/, /^제외 조건/];
/** 다른 제품 사례에서 문제, 해결, 적용 조건, 제외 조건이 적힌 줄만 고른다. 하나라도 없으면 쓰지 않는다. */
export function principleRanges(markdown) {
  const lines = linesOf(markdown), names = lines.map(line => line.match(/^- (?:\*\*)?([^:：]+)[:：]\s*(?:\*\*)?\s*\S/)?.[1].trim() ?? "");
  // "적용 조건 / 제외 조건"처럼 한 줄에 묶어 적은 것도 두 칸이 다 있는 것으로 본다.
  const found = PRINCIPLE_FIELDS.map(field => names.findIndex(name => name.split("/").some(part => field.test(part.trim()))));
  return found.includes(-1) ? null : [...new Set(found)].map(index => [index, index]);
}

// ---- 요청 유형: 자료를 고르는 기준 ----

const REQUEST_TYPE_LINE = /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?(?:요청|작업) 유형(?:\*\*)?[ \t]*[:：](?:\*\*)?[ \t]*(.+)$/gm;
const REQUEST_TYPES = { redesign: ["redesign", "new", "새화면", "재설계", "새화면·재설계", "새화면/재설계", "신규제작"], partial: ["partial", "부분수정"] };
// 글을 고치는 요청. 자료 범위는 부분 수정과 같고 문구 규칙을 더한다.
const COPY_TYPE = ["copy", "문구수정"];
/** 요청문에 적힌 유형들. 알 수 없는 값은 undefined다. */
const writtenTypes = request => [...request.matchAll(REQUEST_TYPE_LINE)].map(match => {
  const key = nameKey(match[1]).replace(/[.*]+$/g, "");
  return COPY_TYPE.includes(key) ? "copy" : Object.keys(REQUEST_TYPES).find(type => REQUEST_TYPES[type].includes(key));
});
/** 요청문에 적은 값, 화면 설정, 넓은 쪽(redesign) 순서로 정한다. 내용으로 짐작하지 않는다. 알 수 없거나 서로 다르게 적었으면 넓은 쪽이다. */
export function requestTypeOf(request, screen = {}) {
  const written = writtenTypes(request), [type] = written;
  if (written.length > 0 && (new Set(written).size > 1 || !type)) return { value: "redesign", source: "request_unclear" };
  if (type) return type === "copy" ? { value: "partial", source: "request", copy: true } : { value: type, source: "request" };
  if (screen.requestType !== undefined) {
    if (!Object.hasOwn(REQUEST_TYPES, screen.requestType)) block("config_invalid", "requestType은 redesign 또는 partial입니다.");
    return { value: screen.requestType, source: "config" };
  }
  return { value: "redesign", source: "default" };
}

const HOW = '글을 고치는 요청이면 "요청 유형: 문구 수정", 새로 만들거나 다시 설계하는 요청이면 "요청 유형: 새 화면"이나 "요청 유형: 재설계"를 적는다';
/**
 * 문구 규칙과 콘텐츠 평가를 넣을지. 요청문에 적힌 유형만 본다. 요청 내용에서 짐작하지 않고, 적힌 유형을 다시 판단하지도 않는다.
 * 화면 설정의 유형은 늘 붙는 자료 범위이지 이번 요청의 뜻이 아니라서 켜지 않는다. 소개 문구 절차는 화면 설정의 surface가 정한다.
 */
export function copyNeed({ value, source, copy }, surface, request = "") {
  if (source === "request" && (copy || value === "redesign")) {
    const intro = surface === "intro" ? { on: true } : { on: false, ...(surface === "task" ? {} : { notice: '화면 설정에 surface가 없어 소개 문구 절차를 넣지 않음. 소개 화면이면 surface: "intro"를 적는다' }) };
    return { on: true, reason: copy ? "copy_edit" : "redesign", intro };
  }
  const [reason, notice] = source === "request" ? ["partial", '글을 고치는 요청이면 "요청 유형: 문구 수정"을 적는다']
    : source === "request_unclear" ? writtenTypes(request).includes(undefined) ? ["type_unknown", `적힌 요청 유형을 알 수 없음. ${HOW}`] : ["type_conflict", `서로 다른 요청 유형이 적혀 있음. ${HOW}`]
    : source === "config" ? ["type_from_config", `요청문에 유형이 없음. 화면 설정의 유형으로는 넣지 않음. ${HOW}`] : ["no_type", `요청문에 유형이 없음. ${HOW}`];
  return { on: false, reason, notice };
}

/**
 * 이번 실행에 넣지 않을 이유. 넣을 것이면 null이다.
 * - answersFor: 그 화면에서 고른 답(채택 이유 등)이 담긴 자료. 화면에 미노출 시험(blindTest)을 켰을 때만 뺀다.
 * - useFor: 자료가 쓰이는 요청 유형. 적지 않은 절차(skill)는 화면 전체를 설계하는 절차로 보고 부분 수정에서 뺀다.
 *   절차와 전략에만 적을 수 있다. 규칙, 정책, 메뉴, 앱 틀, 화면은 유형을 이유로 뺄 수 없다.
 */
function leaveOut(kind, source, { type, screenId, blind }) {
  for (const [key, allowed] of [["answersFor", value => ID.test(value)], ["useFor", value => Object.hasOwn(REQUEST_TYPES, value)]]) {
    if (isObject(source) && source[key] !== undefined && !(strings(source[key]) && source[key].every(allowed))) block("config_invalid", `${kind}: ${key} 형식이 올바르지 않습니다.`);
  }
  if (source?.useFor !== undefined && !["skill", "strategy"].includes(kind)) block("config_invalid", `${kind}: useFor는 절차(skillRefs)와 전략(strategy) 자료에만 적을 수 있습니다.`);
  if (blind && source?.answersFor?.includes(screenId)) return "blind_test";
  if (source?.useFor ? !source.useFor.includes(type) : kind === "skill" && type === "partial") return "not_for_request_type";
  return kind === "strategy" && type === "partial" ? "not_needed_for_partial" : null;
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

const DOUBT = { none: "이번 요청에 영향이 없다고 했으나 인용한 말을 요청문에서 확인하지 못함", affected: "이번 요청에 필요한 자료임(정하지 못한 판단이 있음)", unknown: "이번 요청에 필요한지 알 수 없음", unanswered: "이번 요청에 필요한지 평가 AI가 답하지 않아 확인하지 못함" };
/** 물은 자료마다 답 하나로 모은다. 겹치면 나쁜 쪽을 쓰고, 이유 없는 "영향 없음"과 빠진 답은 답하지 않은 것이다. */
export const collectGapAnswers = (rows, kinds) => kinds.map(kind => {
  const answers = rows.filter(row => row.id === kind && (row.verdict !== "none" || row.reason.trim() !== ""));
  const worst = ["affected", "unknown", "none"].map(verdict => answers.find(row => row.verdict === verdict)).find(Boolean);
  return { id: kind, verdict: worst?.verdict ?? "unanswered", quote: worst?.quote ?? "" };
});
/** 한계로 남기지 않을 자료. 부분 수정의 전략 자료(needed: false)이거나, 등록하지 않은 자료이고 요청문 인용까지 맞는 "영향 없음"이다. */
export const contextCleared = (gap, answers) => gap.needed === false || gap.registered === false && Array.isArray(answers) && answers.some(item => item.id === gap.kind && item.verdict === "none" && item.verified === true);
export const contextDoubts = (gaps, answers) => gaps.filter(gap => !contextCleared(gap, answers))
  .map(({ kind, registered, reason }) => ({ kind, reason: registered ? reason : `${reason}. ${DOUBT[answers.find(item => item.id === kind)?.verdict] ?? DOUBT.unknown}` }));

/** 넣지 않은 자료의 기록. 무엇을 얼마나 뺐는지 남긴다. */
function omission(reader, kind, source, reason) {
  const file = reader.read(source, kind), ranges = source.sections === undefined ? null : cutSections(file, source.sections, kind);
  const text = ranges === null ? file.text : mergeRanges(ranges).map(([start, end]) => linesOf(file.text).slice(start, end + 1).join("\n")).join("\n");
  // 글과 위치는 새는지 확인할 때만 쓰고 실행 기록에는 남기지 않는다.
  return Object.defineProperties({ kind, label: `${path.basename(file.repo)}:${file.path}`, sha: file.sha, chars: text.length, reason }, { text: { value: text }, at: { value: [file.key, ranges] } });
}

export function collectContext({ config, reader, productId, screenId, request = "" }) {
  const { product, screen } = selectProduct(config, productId, screenId);
  const requestType = requestTypeOf(request, screen), blind = screen.blindTest ?? false, omitted = [];
  if (typeof blind !== "boolean") block("config_invalid", "blindTest는 true 또는 false입니다.");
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
    const listed = kind === "screen" ? screen.sources : product[kind] ?? [];
    if (!Array.isArray(listed)) block("config_invalid", `${kind}는 목록이어야 합니다.`);
    const why = new Map(listed.map(source => [source, leaveOut(kind, source, { type: requestType.value, screenId, blind })]));
    // 부분 수정에서 뺀 전략 자료도 비어 있는지는 확인해 알린다. 미노출 시험에서 뺀 자료는 없는 것과 같다.
    const sources = listed.filter(source => why.get(source) !== "blind_test" && why.get(source) !== "not_for_request_type"), needed = !(kind === "strategy" && requestType.value === "partial");
    for (const source of listed.filter(item => why.get(item))) omitted.push(omission(reader, kind, source, why.get(source)));
    if (!Object.hasOwn(GAP_KINDS, kind) && sources.length === 0) block(`${kind}_missing`, `제품 자료(${kind})가 이번 실행에서 모두 빠졌습니다. 설정의 answersFor를 확인하세요.`);
    if (sources.length === 0) missing.push(kind);
    const empty = sources.filter(source => {
      const file = bundle.add(kind, source, { inject: needed });
      if (source.sections === undefined) return !hasBody(file.text, kind);
      return !cutSections(file, source.sections, kind).every(([start, end]) => sectionHasBody(linesOf(file.text).slice(start, end + 1), kind));
    }).map(source => source.path);
    if (!Object.hasOwn(GAP_KINDS, kind)) {
      if (empty.length > 0) block(`${kind}_missing`, `제품 자료(${kind})에 내용이 없습니다: ${empty.join(", ")}`);
    } else if (sources.length === 0 || empty.length > 0) {
      if (sources.length > 0 && empty.length === sources.length) missing.push(kind);
      // 등록했는데 빈 것은 필요하다고 정한 자료다. 등록하지 않은 것은 이번 요청에 필요한지 평가 AI에게 묻는다.
      gaps.push({ kind, registered: sources.length > 0, reason: `${GAP_KINDS[kind]} 자료가 ${empty.length > 0 ? `비어 있거나 빈 구역이 있음: ${empty.join(", ")}` : listed.length > 0 ? "이번 실행에서 빠짐(설정의 answersFor·useFor)" : "설정에 없음"}`, ...(needed ? {} : { needed: false }) });
    }
  }
  const { items, shared } = readRequired(product, screen, bundle);
  const common = { status: commonStatus(shared, bundle.wholeTexts(["nav", "shell", "screen"])), omitted: shared.omitted };
  // required는 지금까지처럼 원문을 화면에서 찾는 항목이다. 뜻만 지킬 것과 바꿔도 되는 것은 content에만 둔다.
  const fields = readDataFields(screen), states = readStateMeanings(screen);
  for (const [index, { field }] of fields.entries()) if (!hasField(bundle.add("required", screen.dataFields[index].source, { inject: false }).text, field)) block("data_field_stale", `데이터 칸이 원본에 없습니다: ${field}. 제품에 있는 칸만 적을 수 있습니다.`);
  // 첫 번째 상태에 보이지 않는 칸은 넣어 볼 화면이 없다. 시안에 새로 만들게 하지 않는다.
  const shown = fields.filter(item => item.states === null || item.states.includes(screen.states[0]));
  return { productId, screenId, product, screen, colors, missing, gaps, bundle, reader, requestType, uxPlan: uxPlanNeed(request, requestType), copy: copyNeed(requestType, screen.surface, request), blind, omitted, required: items.filter(item => [null, "exact"].includes(item.class)), contractItems: items.filter(item => item.href !== undefined || item.role !== undefined), content: { items, states, common }, data: { fields: shown, noSlot: fields.filter(item => !shown.includes(item)).map(item => item.field), ...dataPlan(shown, states, screen.states) } };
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

const TABLE_SEP = /^\|(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*$/;
const TABLE_ROW_X = /^\|\s*X\d/;

/** 표 행 기준: 머리글과 구분선, 첫 칸이 X로 시작하는 행만 고른다. 표가 없으면 null. */
function tableRanges(lines) {
  const first = lines.findIndex(line => TABLE_ROW_X.test(line));
  if (first === -1) return null;
  const sep = lines.slice(0, first).map((line, index) => index).reverse().find(index => TABLE_SEP.test(lines[index]));
  if (sep === undefined || sep < 1 || !lines[sep - 1].startsWith("|")) return null;
  const ranges = [[sep - 1, sep]];
  for (let index = sep + 1; index < lines.length && lines[index].startsWith("|"); index += 1) {
    if (TABLE_ROW_X.test(lines[index])) ranges.push([index, index]);
  }
  return ranges.length > 1 ? ranges : null;
}

/** 절 기준(제목 시작과 포함 글자)으로 찾는다. 다음 같은 단계 이상의 제목 전까지가 그 절이다. */
function sectionRanges(lines, rule) {
  const headings = headingsOf(lines);
  const endOf = from => headings.find(item => item.index > from.index && item.level <= from.level)?.index ?? lines.length;
  const top = headings.find(item => item.line.startsWith(rule.heading));
  const own = top && headings.find(item => item.index >= top.index && item.index < endOf(top) && item.line.includes(rule.contains));
  if (!own) return null;
  return { ranges: [[top.index, endOf(top) - 1]], own, top, endOf };
}

/** 정본 글에서 규칙이 가리키는 절 또는 표 행을 찾는다. 찾지 못하면 이유만 돌려준다. */
export function locateRule(text, rule) {
  const lines = linesOf(text);
  if (rule.rows) {
    const ranges = tableRanges(lines);
    if (!ranges) return { reason: "정본에 이 표가 없음" };
    const body = ranges.map(([start, end]) => lines.slice(start, end + 1).join("\n")).join("\n");
    return hasBody(body, "policy") ? { ranges, body } : { reason: "본문 없음" };
  }
  const found = sectionRanges(lines, rule);
  if (!found) return { reason: "정본에 이 절이 없음" };
  if (!hasBody(lines.slice(found.own.index + 1, found.endOf(found.own)).join("\n"), "policy")) return { reason: "본문 없음" };
  return { ranges: found.ranges, body: lines.slice(found.top.index, found.endOf(found.top)).join("\n") };
}

const ruleLabel = rule => `${rule.label}(${rule.path} ${rule.rows ? "표 X행" : `§${rule.heading.replace(/[# ]/g, "")}`})`;
/** 요청문에 이미 있는 글인지. 설정이 정본 파일을 직접 넣은 경우다. */
const alreadyGiven = ({ config, bundle, rule, body }) => bundle.documents().some(doc => doc.label === `${path.basename(config.designSystem.repo)}:${rule.path}` && linesOf(doc.text).join("\n").includes(body));
const expertRow = row => ({ id: row.id, label: row.label, status: row.status === "PASS" ? "PASS" : "NOT_RUN", reason: row.reason, sha: row.sha ?? null, ...(row.chars !== undefined ? { chars: row.chars } : {}) });

/**
 * 정본의 절 또는 표 행을 넣는다. 정본에 없거나 본문이 없거나 글자 수 상한을 넘으면 멈추지 않고 이유를 남긴다.
 * 결과의 모양은 기존 강약 기준과 같다. extra가 참이면 정본 파일 해시와 글자 수를 더한다.
 */
function addSection({ config, context, request, kind, rule, extra = false }) {
  const { bundle } = context;
  const where = { id: rule.id, label: ruleLabel(rule) };
  const absent = reason => ({ ...where, status: "NOT_RUN", reason });
  try {
    const source = { repo: "design-system", path: rule.path };
    const file = bundle.add(kind, source, { inject: false });
    const located = locateRule(file.text, rule);
    if (located.reason) return absent(located.reason);
    const { ranges, body } = located;
    // 설정이 이미 넣은 글이면 글자 수는 늘지 않는다. 평가에도 보이도록 용도만 더한다.
    const already = alreadyGiven({ config, bundle, rule, body });
    if (!already && measureInput({ context, request, limit: Infinity }).chars + body.length + 20 > config.limits.contextChars) return absent("글자 수 상한을 넘어 넣지 못함");
    bundle.add(kind, source, { ranges });
    const row = { ...where, status: "PASS", reason: already ? "이미 자료에 있음" : null };
    return extra ? { ...row, sha: file.sha, chars: body.length } : row;
  } catch (error) {
    if (!(error instanceof BlockedError)) throw error;
    return absent("정본에서 읽지 못함");
  }
}

/** 두 절을 넣는다. 정본에 없거나 본문이 없거나 글자 수 상한을 넘으면 멈추지 않고 넣지 못한 이유를 남긴다. */
function addExpressionRules({ config, context, request }) {
  return EXPRESSION_RULES.map(rule => addSection({ config, context, request, kind: EXPRESSION_KIND, rule }));
}

// ---- 전문 기준: 움직임·접근성·표기. 조건에 맞을 때만 넣는다. 문장은 정본에만 있다. ----

export const EXPERT_KIND = "expert-rule";
const MOTION = { path: "docs/rules/motion.md" };
export const EXPERT_RULES = [
  { id: "accessibility", label: "접근성 기준", path: "docs/06-qa-checklist.md", rows: true, when: () => true, whenLabel: null },
  { id: "loading-layout", label: "불러오는 화면의 배치", ...MOTION, heading: "### 1.11 ", contains: "불러오는 화면", when: facts => facts.loading, whenLabel: "화면 상태에 loading이 없고 뜻이 진행 중인 상태도 없음" },
  { id: "motion-reduced", label: "감소 모드", ...MOTION, heading: "### 1.2 ", contains: "감소 모드", when: facts => facts.motionCode || facts.motionAsked, whenLabel: "움직임 코드가 없고 요청문에 움직임 언급도 없음" },
  { id: "motion-forbidden", label: "움직임 금지", ...MOTION, heading: "### 1.3 ", contains: "금지", when: facts => facts.motionCode || facts.motionAsked, whenLabel: "움직임 코드가 없고 요청문에 움직임 언급도 없음" },
  { id: "motion-timing", label: "시간과 이징", ...MOTION, heading: "### 1.1 ", contains: "시간과 이징", when: facts => facts.motionCode || facts.motionAsked, whenLabel: "움직임 코드가 없고 요청문에도 움직임 언급이 없음" },
  { id: "number-format", label: "숫자·금액·날짜 표기", path: "docs/04-guidelines.md", heading: "## 3. ", contains: "숫자", when: facts => facts.numbers, whenLabel: "설정에 숫자 칸이 적혀 있지 않고 요청문에도 숫자·금액·날짜 표기 언급이 없음" },
];
// 소개 화면(surface "intro")의 새 화면·재설계에만 더한다. 정본 절 위치는 실제 문서 제목으로 확인했다.
// use는 목차에 적는 읽을 때, needs는 요청문에 함께 있어야 하는 제한 기준이다. 제한 없이 권장만 주지 않는다.
const MOTION_LIMITS = ["motion-reduced", "motion-forbidden"];
const DECORATION = { path: "docs/rules/decoration.md" };
export const INTRO_RULES = [
  { id: "intro-motion", label: "소개 화면 쓰임새(움직임)", ...MOTION, heading: "### 1.12 ", contains: "소개 화면", when: () => true, whenLabel: null, use: "움직임을 어디에 어떻게 쓸지 정할 때", needs: MOTION_LIMITS },
  { id: "intro-motion-pattern", label: "움직임 패턴 고르기", ...MOTION, heading: "### 1.13 ", contains: "움직임 패턴", when: () => true, whenLabel: null, use: "움직임 패턴을 고를 때", needs: MOTION_LIMITS },
  { id: "intro-layout", label: "전폭·구성 패턴 고르기", path: "docs/rules/responsive-layout.md", heading: "### 1.1 ", contains: "구성 패턴", when: () => true, whenLabel: null, use: "구역의 폭과 구성 패턴을 고를 때" },
  { id: "intro-decoration-count", label: "장식 개수와 자리", ...DECORATION, heading: "### 1.1 ", contains: "장식 개수", when: () => true, whenLabel: null, use: "장식을 몇 개, 어디에 둘지 정할 때" },
  { id: "intro-decoration-face", label: "브랜드 표현 면", ...DECORATION, heading: "### 1.2 ", contains: "브랜드 표현 면", when: () => true, whenLabel: null, use: "브랜드 색이나 그림을 넓은 면에 쓸지 정할 때", needs: ["expression-level"] },
];
/**
 * 소개 화면의 새 화면·재설계인지. 부분 수정과 문구 수정은 아니다.
 * 유형을 적지 않은 기본값(source "default")이고 색·문구만 바꾸는 말이면 소개 화면이라도 제외한다(기존 styleOnly 판별 재사용).
 */
export const isIntroBuild = (context, request = "") => context.screen?.surface === "intro" && context.requestType?.value === "redesign"
  && !(context.requestType.source === "default" && styleOnlyRequest(request));
// 낱말 경계로 잡아 promotion·emotion·공개 전환 같은 말에 걸리지 않게 한다.
export const MOTION_CODE = /\btransition\b|\banimation\b|\banimate-[\w-]+|@keyframes|\bframer-motion\b|<motion\.|\bmotion-(?:safe|reduce)\b|\bmotion\/react\b/i;
// 한국어 "모션"은 앞 글자가 한글이면 프로모션·이모션이므로 걸리지 않게 한다.
export const MOTION_ASK = /움직|애니메이션|(?<![가-힣A-Za-z])모션|애니메이트|페이드|슬라이드로|화면 전환|전환 효과|전환 시간|전환 애니메이션|\btransition\b|\banimat|\bframer\b|\bmotion\b/i;
const NUMBER_ASK = /숫자|금액|날짜|시각|시간 표기|표기|통화/;

/** 움직임·로딩·숫자 여부를 한 번만 계산한다. 화면 원본과 앱 틀의 글, 요청문, 화면 설정만 본다. */
export function expertFacts({ bundle, context, request }) {
  const code = bundle.documents(["screen", "shell"]).some(doc => MOTION_CODE.test(doc.text));
  return {
    motionCode: code, motionAsked: MOTION_ASK.test(request), intro: isIntroBuild(context, request),
    loading: context.screen.states.includes("loading") || context.content.states.some(item => item.outcome === "progress"),
    numbers: (context.screen.dataFields ?? []).some(item => ["number", "amount", "date"].includes(item.kind)) || NUMBER_ASK.test(request),
  };
}

// ---- 필수 디자인 규칙(R5): 새 화면·재설계 완성 시안에 우리 필수 절·행을 정본 원문 그대로 싣는다. 목록은 이 한 곳에만 둔다. ----
export const REQUIRED_KIND = "required-rule";
const REQUIRED_DOC = "docs/02-foundation.md";
export const REQUIRED_RULES = [
  // 작업 바탕 행은 v1.2.0에서 생겼다. 더 옛 정본에 고정한 설정이 멈추지 않도록 없으면 요약에 이름과 이유만 남긴다.
  { id: "bg-work", label: "작업 바탕 행(02 §4)", path: REQUIRED_DOC, cell: "작업 바탕", optional: true },
  { id: "typo", label: "타이포 역할(02 §6)", path: REQUIRED_DOC, heading: "## 6. ", contains: "타이포" },
  { id: "action", label: "행동 위계(02 §7)", path: REQUIRED_DOC, heading: "## 7. ", contains: "행동 위계" },
  { id: "rhythm", label: "시각 리듬(02 §10.3)", path: REQUIRED_DOC, heading: "### 10.3 ", contains: "Visual Rhythm" },
  { id: "composition", label: "구성 패턴(02 §10.5)", path: REQUIRED_DOC, heading: "### 10.5 ", contains: "Composition" },
  ...["H1", "A1", "C1", "D2", "T1"].map(id => ({ id: `qa-${id}`, label: `QA ${id}(06)`, path: "docs/06-qa-checklist.md", cell: id })),
];

/** 표의 첫 칸이 cell인 행과 그 머리글·구분선. 없으면 null. */
function cellRanges(lines, cell) {
  const row = lines.findIndex(line => line.startsWith("|") && line.split("|")[1]?.trim() === cell);
  if (row === -1) return null;
  const sep = lines.slice(0, row).map((_, index) => index).reverse().find(index => TABLE_SEP.test(lines[index]));
  if (sep === undefined || sep < 1 || !lines[sep - 1].startsWith("|")) return null;
  return [[sep - 1, sep], [row, row]];
}

/** 제목 시작과 포함 글자가 모두 맞는 첫 절. 같은 번호의 다른 절에 가려지지 않게 포함 글자도 함께 본다. */
function sectionFor(lines, rule) {
  const headings = headingsOf(lines);
  const top = headings.find(item => item.line.startsWith(rule.heading) && item.line.includes(rule.contains));
  if (!top) return null;
  const end = headings.find(item => item.index > top.index && item.level <= top.level)?.index ?? lines.length;
  return [[top.index, end - 1]];
}

/** 필수 규칙을 찾는다. 찾지 못하거나 본문이 비었으면 null. */
export function locateRequired(text, rule) {
  const lines = linesOf(text);
  const ranges = rule.cell ? cellRanges(lines, rule.cell) : sectionFor(lines, rule);
  if (!ranges) return null;
  // 제목이나 표 첫 칸만 있는 빈 절은 전달된 본문이 아니다. 기존 hasBody와 같은 기준으로 본다.
  const own = rule.cell
    ? lines[ranges.at(-1)[0]].split("|").slice(2).some(cell => cell.trim() !== "")
    : hasBody(lines.slice(ranges[0][0] + 1, ranges[0][1] + 1).join("\n"), "policy");
  if (!own) return null;
  const body = ranges.map(([start, end]) => lines.slice(start, end + 1).join("\n")).join("\n");
  return { ranges, body };
}

/**
 * 완성 시안(재설계)만 필수 규칙을 넣는다. 하나라도 빠지거나 못 읽거나 상한을 넘으면 AI를 부르기 전에 멈춘다.
 * 작은 수정·부분 요청은 null을 돌려주고 아무것도 더하지 않아 요청문이 예전과 같다.
 */
function addRequiredRules({ config, context, request, type }) {
  if (type !== "redesign") return null;
  const found = [], skipped = [], missing = [];
  for (const rule of REQUIRED_RULES) {
    let reason = null;
    try {
      const file = context.bundle.add(REQUIRED_KIND, { repo: "design-system", path: rule.path }, { inject: false });
      const located = locateRequired(file.text, rule);
      if (located) { found.push({ id: rule.id, label: rule.label, path: rule.path, ranges: located.ranges, sha256: sha256(located.body), status: "PASS" }); continue; }
      reason = "정본에 없거나 본문이 없음";
    } catch (error) {
      if (!(error instanceof BlockedError)) throw error;
      reason = "정본에서 읽지 못함";
    }
    const row = { id: rule.id, label: rule.label, path: rule.path, status: "NOT_RUN", reason };
    if (rule.optional) skipped.push(row); else missing.push(row);
  }
  // 멈출 때도 찾은 규칙과 빠진 규칙을 기록에 남긴다(run.blocked에 함께 적힌다).
  const listed = () => [...found, ...skipped, ...missing];
  if (missing.length > 0) {
    throw Object.assign(new BlockedError("required_rule_missing", `필수 디자인 규칙이 빠져 완성 시안을 만들지 않습니다: ${missing.map(item => `${item.label}(${item.reason})`).join(", ")}`), { details: { required_rules: listed() } });
  }
  const limit = config.limits.contextChars, before = measureInput({ context, request, limit: Infinity }).chars;
  for (const unit of found) context.bundle.add(REQUIRED_KIND, { repo: "design-system", path: unit.path }, { ranges: unit.ranges });
  const after = measureInput({ context, request, limit: Infinity }).chars;
  if (after > limit) {
    const message = before > limit
      ? `필수 디자인 규칙과 무관하게 입력이 이미 상한(${limit}자)을 넘습니다(${before}자). 자르지 않고 멈춥니다.`
      : `필수 디자인 규칙(${found.map(unit => unit.label).join(", ")})을 넣으면 입력 상한(${limit}자)을 넘습니다(실제 ${after}자). 자르지 않고 멈춥니다.`;
    throw Object.assign(new BlockedError("context_too_large", message), { details: { required_rules: listed(), input: { chars: after, limit, before_required: before } } });
  }
  return listed();
}

/** 파일로 주는 전문 지식의 상한. 넘는 파일은 자르지 않고 빼고 이유를 남긴다. */
export const EXPERT_FILE_LIMITS = { count: 12, bytes: 64 * 1024, tocChars: 1000 };
export const EXPERT_FILE_DIR = "references";

/** 요청문에 넣는 파일 목차. 경로, 읽을 때, 글자 수만 적는다. 폴더를 찾아보게 하지 않는다. */
export const expertToc = files => (files.length === 0 ? "" : [
  "<전문 지식 파일>",
  "작업 폴더에 둔 정본 원문이다. 아래 결정을 하기 전에 그 파일을 처음부터 끝까지 읽고 정한다. 적힌 경로만 열고 폴더를 찾아보지 않는다. 고치지 않는다.",
  ...files.map(file => `- ${file.name}: ${file.use} 읽는다(${file.chars}자)`), "</전문 지식 파일>",
].join("\n"));

/** 주기로 한 파일을 모두 거둔다. 목차만 남거나 파일만 남지 않게 함께 뺀다. */
export function withdrawExpertFiles(context, reason) {
  const ids = context.expertFiles.map(file => file.id);
  context.expert = context.expert.map(row => (ids.includes(row.id) ? { id: row.id, label: row.label, status: "NOT_RUN", reason, sha: null } : row));
  context.expertFiles = [];
  context.expertToc = "";
}

/**
 * 소개 화면 전용 기준. 기존 자료(문구 규칙·말투·사례 등)가 모두 들어간 뒤, 남은 자리에만 넣는다.
 * 감소·금지 절은 요청문에 넣고, 소개 절은 정본 원문을 작업 폴더의 파일로 준다. 요청문에 이미 있는 절은 파일로 또 주지 않는다.
 * 권하는 절은 짝이 되는 제한 절(needs)이 요청문에 있을 때만 준다. 소개 화면이 아니면 아무것도 바꾸지 않는다.
 */
export function addIntroRules({ config, context, request }) {
  const facts = expertFacts({ bundle: context.bundle, context, request });
  const rows = [...(context.expert ?? [])];
  if (!facts.intro) return rows;
  const put = row => { const at = rows.findIndex(item => item.id === row.id); if (at === -1) rows.push(row); else rows[at] = row; };
  const inPrompt = rule => put(expertRow(addSection({ config, context, request, kind: EXPERT_KIND, rule, extra: true })));
  const isPass = id => [...rows, ...(context.expression ?? [])].some(item => item.id === id && item.status === "PASS");
  for (const id of ["motion-reduced", "motion-forbidden"]) if (!isPass(id)) inPrompt(EXPERT_RULES.find(rule => rule.id === id));
  const files = [];
  let bytes = 0;
  for (const rule of INTRO_RULES) {
    const where = { id: rule.id, label: ruleLabel(rule) }, absent = reason => put({ ...where, status: "NOT_RUN", reason, sha: null });
    let file;
    try { file = context.bundle.add(EXPERT_KIND, { repo: "design-system", path: rule.path }, { inject: false }); } catch (error) {
      if (!(error instanceof BlockedError)) throw error;
      absent("정본에서 읽지 못함");
      continue;
    }
    const located = locateRule(file.text, rule);
    if (located.reason) { absent(located.reason); continue; }
    if (alreadyGiven({ config, bundle: context.bundle, rule, body: located.body })) { inPrompt(rule); continue; }
    const missing = (rule.needs ?? []).filter(id => !isPass(id));
    if (missing.length > 0) { absent(`함께 지킬 제한 기준(${missing.join(", ")})을 요청문에 넣지 못해 파일을 주지 않음`); continue; }
    // 줄 끝 표시까지 정본 그대로 쓴다. 줄 번호는 linesOf와 같다.
    const text = located.ranges.map(([start, end]) => file.text.split("\n").slice(start, end + 1).join("\n")).join("\n"), size = Buffer.byteLength(text);
    if (files.length >= EXPERT_FILE_LIMITS.count || bytes + size > EXPERT_FILE_LIMITS.bytes) { absent("파일 개수나 크기 상한을 넘어 주지 못함"); continue; }
    bytes += size;
    files.push({ id: rule.id, name: `${EXPERT_FILE_DIR}/${rule.id}.md`, use: rule.use, source: `${path.basename(config.designSystem.repo)}:${rule.path}`, path: rule.path, ranges: located.ranges, sha: file.sha, sha256: sha256(text), bytes: size, chars: text.length, text });
    put({ ...where, status: "PASS", reason: null, sha: file.sha, chars: text.length, via: "file" });
  }
  Object.assign(context, { expert: rows.map(row => (row.status === "PASS" && !row.via ? { ...row, via: "prompt" } : row)), expertFiles: files, expertToc: expertToc(files) });
  if (files.length > 0 && (context.expertToc.length > EXPERT_FILE_LIMITS.tocChars || measureInput({ context, request, limit: Infinity }).chars > config.limits.contextChars)) {
    withdrawExpertFiles(context, "파일 목차를 넣을 자리가 없어 목차와 파일을 모두 주지 않음");
  }
  return context.expert;
}

/** 조건에 맞는 전문 기준을 넣는다. 조건이 안 맞으면 SKIPPED와 조건을 남긴다. */
export function addExpertRules({ config, context, request }) {
  const facts = expertFacts({ bundle: context.bundle, context, request });
  return EXPERT_RULES.map(rule => {
    if (!rule.when(facts)) return { id: rule.id, label: rule.label, status: "SKIPPED", reason: rule.whenLabel, sha: null };
    return expertRow(addSection({ config, context, request, kind: EXPERT_KIND, rule, extra: true }));
  });
}

/**
 * 시안 HTML의 CSS에서 기계로 읽은 움직임 사실만 센다. 판정하지 않는다. 정규식으로 읽은 것이라 완전하지 않다.
 * 1회성 전환만 길이를 센다(infinite 반복은 따로). 지연 시간(두 번째 시간 값)은 길이로 세지 않는다.
 * 시간을 var(...)로만 적은 것은 읽지 못함으로 센다. 글이 없으면 unknown이다.
 */
export function motionFacts(html) {
  if (typeof html !== "string") return { status: "unknown", note: "시안 HTML을 읽지 못함" };
  // 스타일과 인라인 style, 스크립트 글에서 CSS 주석을 뺀 뒤 쉼표로 나뉜 항목마다 따로 센다.
  const css = ([...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map(match => match[1])
    .concat([...html.matchAll(/\sstyle\s*=\s*("([^"]*)"|'([^']*)')/gi)].map(match => match[2] ?? match[3]))
    .concat([...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1]))).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
  const declarations = [...css.matchAll(/(?:^|[\s{;"'])(transition|animation)(-property|-duration|-iteration-count)?\s*:\s*([^;}{"']*)/gi)];
  let transitionAll = 0, longOneShot = 0, infinite = 0, unreadable = 0;
  for (const [, name, suffix = "", value] of declarations) {
    const kind = suffix.toLowerCase();
    for (const part of value.split(",")) {
      const text = part.trim();
      if (kind === "-property") { if (/^all\b/i.test(text)) transitionAll += 1; continue; }
      if (kind === "-iteration-count") { if (/\binfinite\b/i.test(text)) infinite += 1; continue; }
      if (/\binfinite\b/i.test(text)) { infinite += 1; continue; }
      if (name.toLowerCase() === "transition" && /^all\b/i.test(text)) transitionAll += 1;
      const first = text.match(/(\d*\.?\d+)\s*(ms|s)\b/i);
      if (!first) { if (/var\(/i.test(text)) unreadable += 1; continue; }
      // 첫 시간 값이 1회 길이다. 두 번째 값은 지연이라 세지 않는다.
      if ((first[2].toLowerCase() === "s" ? Number(first[1]) * 1000 : Number(first[1])) > 400) longOneShot += 1;
    }
  }
  const reducedRule = /prefers-reduced-motion/i.test(css);
  const none = declarations.length === 0 && transitionAll === 0;
  return {
    status: "measured", none, transitionAll, longOneShot, infinite, unreadable, reducedRule,
    line: none ? "CSS에서 움직임 선언을 찾지 못함" : `transition: all ${transitionAll}곳, 400ms 넘는 1회성 전환 ${longOneShot}곳, infinite 반복 ${infinite}곳, 시간을 변수로만 적어 읽지 못함 ${unreadable}곳, prefers-reduced-motion 규칙 ${reducedRule ? "있음" : "없음"}`,
    note: "CSS에서 정규식으로 읽은 사실이며 완전하지 않다. 스크립트 animate()와 SVG 움직임은 읽지 않는다. 판정이 아니다.",
  };
}

const LATE_MOTION_IDS = ["motion-timing", "motion-reduced", "motion-forbidden"];

/**
 * 우리 움직임 절(§1.1~1.3)의 글자 수를 제작 전에 한 번 잰다. 평가 때 addSection이 읽는 것과 같은 고정 커밋 원문을 본다.
 * 원문을 못 읽으면 평가 때도 NOT_RUN이라 아무것도 들어가지 않으므로 0이 맞다. 이 0은 run.external에 남긴다.
 */
export function lateMotionSizes({ config, context }) {
  const sizes = {};
  for (const id of LATE_MOTION_IDS) {
    if ((context.expert ?? []).some(row => row.id === id && row.status === "PASS")) continue;
    const rule = EXPERT_RULES.find(item => item.id === id);
    try {
      const file = context.bundle.add(EXPERT_KIND, { repo: "design-system", path: rule.path }, { inject: false });
      const located = locateRule(file.text, rule);
      sizes[id] = located.body ? located.body.length + 20 : 0;
    } catch (error) {
      if (!(error instanceof BlockedError)) throw error;
      sizes[id] = 0;
    }
  }
  return sizes;
}

/** 제작 전에 잡은 움직임 절 몫 가운데 아직 평가 때 넣지 않은 몫. 이미 넣은 절은 빼서 두 번 세지 않는다. */
export function lateMotionPending({ sizes, context }) {
  return LATE_MOTION_IDS.reduce((sum, id) => {
    const done = (context.expertLate ?? []).some(row => row.id === id && row.status === "PASS");
    return sum + (done ? 0 : sizes[id] ?? 0);
  }, 0);
}

/**
 * 평가 직전에 시안을 다시 읽어, 제작 AI가 넣은 움직임이 있으면 §1.2·1.3 원문을 평가·수정 요청문에 더한다.
 * 제작 요청문에 넣은 기준과 섞이지 않게 별도 기록(stage, version)으로 남긴다. 이미 넣은 기준은 다시 넣지 않는다.
 * 소개 화면은 평가 자료가 따로 있어(context.evaluation) 수정 직전에 stage "revise"로만 부른다.
 */
export function addLateMotionRules({ config, context, request, html, version, stage = "evaluate" }) {
  const facts = motionFacts(html);
  if (facts.status !== "unknown" && facts.none) return [];
  const rows = [];
  for (const id of ["motion-timing", "motion-reduced", "motion-forbidden"]) {
    const rule = EXPERT_RULES.find(item => item.id === id);
    if ((context.expert ?? []).some(row => row.id === id && row.status === "PASS")) continue;
    if ((context.expertLate ?? []).some(row => row.id === id && row.status === "PASS")) continue;
    const stamp = { stage, version };
    if (facts.status === "unknown") { rows.push({ id, label: rule.label, status: "NOT_RUN", reason: "시안 HTML을 읽지 못함", sha: null, ...stamp }); continue; }
    const row = addSection({ config, context, request, kind: EXPERT_KIND, rule, extra: true });
    rows.push({ id, label: row.label, status: row.status === "PASS" ? "PASS" : "NOT_RUN", reason: row.reason, sha: row.sha ?? null, ...(row.chars !== undefined ? { chars: row.chars } : {}), ...stamp });
  }
  context.expertLate = [...(context.expertLate ?? []).filter(row => !rows.some(item => item.id === row.id)), ...rows];
  return rows;
}

// ---- 화면 유형별 기본 구성 절 (Web UX Baseline). 명시 설정이 먼저, 없으면 요청 의도, 원본 신호는 신규·재설계에만 쓴다. ----
export const PATTERN_KIND = "pattern", PATTERN_CHECK_KIND = "pattern-check";
export const PATTERN_DOC = "docs/rules/screen-patterns.md";
// 화면 유형 표. 새 유형은 이 표 한 줄과 정본 절 하나로 더한다. 위에 있는 유형이 먼저다.
// words는 화면·페이지·폼 같은 명사(SCREEN)와 붙어 있을 때만 유형으로 본다. alone은 혼자서도 유형인 명사다.
const PATTERN_TYPES = [
  { id: "auth", ko: "로그인(?: ?입력)?|회원 ?가입|가입|비밀번호 ?(?:재설정|찾기)|계정 ?(?:생성|만들기)|인증", en: "log[ -]?in|sign[ -]?in|sign[ -]?up|register|registration|password reset|(?:reset|forgot) password|auth(?:entication)?" },
  { id: "form", ko: "문의|신청|접수|설문|입력|등록|작성", en: "contact|inquiry|feedback|survey", alone: ["폼|양식", "forms?(?! of\\b)"] },
];
const PATTERN_IDS = PATTERN_TYPES.map(row => row.id);
// 명사 뒤에는 조사나 띄어쓰기만 온다. "페이지네이션", "양식장"을 화면으로 읽지 않는다.
const JOSA = "(?=$|[^가-힣]|[은는이가을를에의도만과와로들인입]|으로|부터|까지|하고|처럼|랑)";
const SCREEN = `(?:(?:화면|페이지|폼|양식|모달)${JOSA}|(?:page|screen|form|view|modal)s?\\b)`;
for (const row of PATTERN_TYPES) {
  const alone = row.alone ? `|(?<![가-힣])(?:${row.alone[0]})${JOSA}|\\b(?:${row.alone[1]})\\b` : "";
  row.target = new RegExp(`(?:(?<![가-힣])(?:${row.ko})|\\b(?:${row.en}))[ -]*${SCREEN}${alone}`, "gi");
}
// 인증 절은 폼 절을 함께 적용한다(고정 규칙). 문서 문장에 기대지 않는다. 폼만 고르면 인증은 따라오지 않는다.
const PATTERN_WITH = { auth: ["form"] };
const PATTERN_NOTE = "조작이 필요한 항목([조작]·[실패 상태]처럼 누르거나 입력해야 보이는 것)은 정지 이미지로 확인할 수 없으면 통과로 세지 말고 확인 안 함으로 적는다. 승인된 제품 요구와 다르면 제품을 따르고, 기본안과 다르다는 이유만으로 must로 적지 않는다.";
const PRIORITY_NOTE = "필수 보안·접근성·디자인 기본값 계약은 항상 지킨다 → 승인된 제품 요구 → 공통 화면 기본안 순서다. 제품 결정이 없으면 기본안을 쓴다. 브랜드와 시각 표현은 제품 계약을 따른다. 외부 자료는 이 계약들을 바꾸지 않는다. 제품이 정할 것은 확정하지 말고 가정·질문으로 남기고, 없는 기능을 더하지 않는다.";
// 만들기·수정을 뜻하는 말은 이 목록 하나다. 신규인지 부분 수정인지는 requestTypeOf가 정하고 여기서 다시 나누지 않는다.
const ACTION = "(?:만들|만든|새로|(?<![가-힣])새 |설계|디자인(?=해|하|$)|그려|추가|수정|고쳐|고치|고친|개선|바꿔|바꾸|바꾼|변경|줄여|줄이|줄인|키워|키우|키운|조정|다듬|다시|리뉴얼|정리|필요|크게|from scratch|\\b(?:create|build|make|(?:re)?design|new|update|edit|fix|improve|change|add|adjust|tweak|revise|refine|modernize|refresh|needs?)\\b)";
const ACTS = new RegExp(ACTION, "i"), HAS_SCREEN = new RegExp(SCREEN, "i");
// "색만 바꿔"처럼 바꾸는 범위를 좁힌 말만 찾는다. "브랜드 색만 써서"는 만들 때의 조건이라 해당하지 않는다.
const STYLE_KO = "(?:(?<![검탐모])색(?:상|깔)?|컬러|문구|글자(?: ?크기)?|텍스트|카피)만", STYLE_EN = "(?:the )?(?:\\w+ )?(?:colou?rs?|copy|text|wording)\\b";
// "만"과 동작 사이에는 어떻게 바꿀지를 꾸미는 말만 온다. 그 사이에서 말이 끝나면(줄바꿈·문장 부호, "많아서", "맞추고") 뒤의 동작은 색·문구에 대한 것이 아니다. "밝고 선명하게"는 꾸미는 말이다.
// 그대로 두거나 빼라는 말은 바꾸는 범위가 아니라 지킬 것이다. 애매하면 좁힌 요청으로 보지 않는다.
const KEEPS = "유지|그대로|남기|남겨|두고|제외|빼", CLAUSE_END = "\\S*(?:[.!?。,]|서|요|니다|는데|지만)[ \\t]|\\S*고[ \\t]+(?!\\S*게[ \\t])";
const STYLE_ONLY = new RegExp(`${STYLE_KO}[ \\t]+(?:(?!써|쓰|쓴|사용|이용|활용|넣|담|${KEEPS})(?!${CLAUSE_END})(?!\\S*${SCREEN})\\S+[ \\t]+){0,3}?(?:(?:크게|새로|다시)[ \\t]+)*${ACTION}(?:\\S*\\s*필요)?|\\b(?:needs? to )?only (?:needs? to )?${ACTION} ${STYLE_EN}|${ACTION} only ${STYLE_EN}|${ACTION} ${STYLE_EN} only\\b`, "gi");
// 제외는 그 화면 바로 뒤(한국어)나 바로 앞(영어)에 붙은 말만 본다. "A 화면과 B 화면은 빼고"처럼 이어 적은 것도 같이 뺀다.
const EXCLUDED_AFTER = new RegExp(`^(?:\\s*(?:과|와|이나|하고|,|및)\\s*[^.,\\n]{1,15}?${SCREEN})*(?:은|는|을|를|만|도|이|가)?\\s*(?:제외|빼(?=고|\\s|줘|주|$|[.,])|뺀|말고|없이|외에|이외|생략|아닌|아니라|필요 ?없|그대로 (?:두|둔|둬)|(?:만들|건드리|고치|바꾸|수정하|포함하)지 ?(?:말|마|않)|(?:is |are )?(?:excluded|unchanged|as is)\\b)`, "i");
const EXCLUDED_BEFORE = new RegExp(`\\b(?:except(?: for)?|excluding|exclude|(?:everything|all|anything) but|but not|other than|apart from|instead of|skip|omit|leave out|without(?: (?:changing|touching|modifying))?|(?:don't|do not|never) \\w+)\\s+(?:[\\w-]+(?: ${SCREEN})?(?:,| and| or)\\s+)*(?:(?:the|a|an|any|our|existing|current)\\s+)*$`, "i");
// 그 화면으로 가는 링크, 비슷하게 만들 본보기, 앞뒤 순서를 말한 것은 만들 대상이 아니다.
const REFERRED_AFTER = /^(?:(?:으로|로)\s*(?:가는|이동|연결|돌아가|넘어가|보내)|(?:으로|로|의)?\s*링크|처럼|(?:과|와)\s*(?:같|비슷)|\s*(?:이후|다음|[후전](?=에|\s)))/;
const REFERRED_BEFORE = /\b(?:(?:links?|buttons?|redirects?|go|back|navigates?) to|like|similar to|after|before)\s+(?:(?:the|a|an|our)\s+)?$/i;
// 유형 표에 없는 "이름 + 화면/페이지"는 다른 화면이다. 지시·상태·기기를 말하는 말과 꾸미는 말("깔끔한 화면")은 이름이 아니다.
const NAMED_SCREEN = new RegExp(`([가-힣\\w-]+)\\s*(?:(?:화면|페이지)${JOSA}|(?:page|screen)s?\\b)`, "gi");
const NOT_A_NAME = /^(?:이|그|저|본|새|첫|한|빈|위|아래|기존|현재|지금|해당|전체|모든|원래|이전|다음|다시|새로|웹|모바일|데스크톱|pc|this|that|the|an?|new|existing|current|whole|entire|same|our|my|web|mobile|desktop|redesign|rebuild|improve|update|fix)$|(?:는|은|된|운|던|를|을|에서|대로|으로|부터|[가-힣]{2}한)$/i;
// 원본 신호는 요청문이 지금 화면을 가리킬 때만 쓴다. 화면 폭을 말한 것("모바일 화면", "화면 크기")은 가리킨 것이 아니다.
const POINTS_HERE = new RegExp(`(?<!(?:모바일|데스크톱|좁은|넓은|작은|큰|mobile|desktop|small|narrow|wide|large)\\s*)(?:(?:화면|페이지)(?!\\s*(?:크기|폭|너비))${JOSA}|\\b(?:page|screen)s?\\b(?! (?:size|width)))|(?<![가-힣])(?:이|현재|지금|기존)\\s*(?:폼|양식|모달)${JOSA}|\\b(?:this|current|existing) (?:form|modal|view)\\b`, "i");
const PATTERN_GUIDE = `필요하면 화면 설정에 pattern(${PATTERN_IDS.join(" 또는 ")})을 적는다`;

/** 요청문에서 유형별로 가리킨 자리를 찾는다. 유형 표에 없는 이름의 화면은 other로 센다. 앞 유형이 가져간 자리("로그인 폼")는 뒤 유형이 다시 세지 않는다. */
function mentionsOf(sentence) {
  let rest = sentence;
  const found = [];
  for (const { id, target } of [...PATTERN_TYPES, { id: "other", target: NAMED_SCREEN }]) {
    rest = rest.replace(target, (text, ...groups) => {
      if (id === "other" && NOT_A_NAME.test(groups[0])) return text;
      const at = groups.find(Number.isInteger), before = sentence.slice(0, at), after = sentence.slice(at + text.length);
      const use = EXCLUDED_AFTER.test(after) || EXCLUDED_BEFORE.test(before) ? "excluded" : REFERRED_AFTER.test(after) || REFERRED_BEFORE.test(before) ? "referred" : "target";
      found.push({ id, use });
      return "\0".repeat(text.length);
    });
  }
  return found;
}
/** 바꾸는 범위를 색·문구로 좁힌 요청인지. 좁힌 말을 지우고도 만들기·수정이 남으면("새로 만들고 문구만 다듬어") 아니다. */
function styleOnly(body) {
  const narrowed = body.replace(STYLE_ONLY, "");
  return narrowed !== body && !ACTS.test(narrowed);
}
/** 요청문이 색·문구만 바꾸자는 좁은 요청인지. 유형 줄은 뺀 본문으로 본다. */
export const styleOnlyRequest = request => styleOnly(String(request).replace(REQUEST_TYPE_LINE, ""));
/** 제작 전 구조안을 요구할지와 그 이유. 부분 수정과 색·문구만 바꾸는 요청에는 요구하지 않는다. */
export function uxPlanNeed(request, requestType) {
  if (requestType.value === "partial") return { required: false, reason: "partial" };
  if (styleOnly(request.replace(REQUEST_TYPE_LINE, ""))) return { required: false, reason: "style_only" };
  return { required: true, reason: "redesign" };
}
/**
 * 화면 유형을 정한다. 설정 값이 허용 목록 밖이면 설정 오류로 멈춘다.
 * 신규·재설계(requestTypeOf의 판정)는 원본 신호(비밀번호 입력칸, 폼+제출)도 본다. 부분 수정은 요청 의도만 본다.
 * 흔한 문장만 맞힌다. 애매하면 켜지 않고 이유를 남기며, 인증·폼으로 보였으면 notice를 켜 결과 요약에도 보인다.
 */
export function patternFor({ setting, source, request, type = "redesign" }) {
  if (setting !== undefined) {
    if (!PATTERN_IDS.includes(setting)) throw new BlockedError("config_invalid", `pattern은 ${PATTERN_IDS.join(" 또는 ")}입니다.`);
    return { id: setting, by: "setting" };
  }
  const password = /<input\b[^>]*type=["']password["']/i.test(source), form = /<form\b/i.test(source);
  const body = request.replace(REQUEST_TYPE_LINE, ""), sentences = body.split(/[.!?。\n]+/);
  const every = sentences.flatMap(mentionsOf), all = every.filter(item => item.id !== "other");
  const seen = password || form || all.length > 0 || /로그인|회원 ?가입|비밀번호|\b(?:log[ -]?in|sign[ -]?(?:in|up)|password)\b/i.test(body);
  const none = reason => ({ id: null, by: "none", reason: seen ? `${reason}. ${PATTERN_GUIDE}` : reason, ...(seen ? { notice: true } : {}) });

  if (styleOnly(body)) return none("색·문구만 바꾸는 요청이라 전달하지 않음");

  // 만들기·수정을 말한 문장에서 찾는다. 그 문장에 화면 이름이 없으면("로그인 화면이 답답하다. 고쳐 줘") 요청문 전체에서 찾는다.
  const acting = sentences.filter(text => ACTS.test(text)), declared = requestTypeOf(request).source === "request";
  const pool = acting.some(text => HAS_SCREEN.test(text)) ? acting : acting.length > 0 || declared ? sentences : [];
  const targets = pool.flatMap(mentionsOf).filter(item => item.use === "target").map(item => item.id);
  const excluded = id => !targets.includes(id) && all.some(item => item.id === id && item.use === "excluded");
  // 다른 화면을 이름으로 가리켰으면 원본의 비밀번호 칸(예: 설정 화면의 비밀번호 변경)만으로 인증 화면이라 보지 않는다.
  const elsewhere = !targets.includes("auth") && every.some(item => item.id === "other" && item.use === "target");
  const here = !elsewhere && (body.trim() === "" || POINTS_HERE.test(body));
  if (type === "redesign" && here) {
    if (password && !excluded("auth")) return { id: "auth", by: "signal" };
    if (form && !excluded("form") && !targets.includes("auth") && /제출|검증|오류 복구|입력 오류/.test(body)) return { id: "form", by: "signal" };
  }
  const hit = PATTERN_IDS.find(id => targets.includes(id));
  if (hit) return { id: hit, by: "request" };
  if (all.some(item => item.use === "excluded")) return none("요청문이 그 화면을 제외해 켜지 않음");
  if (all.some(item => item.use === "referred")) return none("링크나 본보기로만 말한 화면이라 켜지 않음");
  if (all.length > 0) return none("만들기·수정 대상인지 애매해 켜지 않음");
  if (seen && elsewhere) return none("요청문이 다른 화면을 이름으로 가리켜 원본의 입력칸만으로는 켜지 않음");
  return none(seen ? "인증·폼으로 보이지만 요청문에서 대상 화면을 찾지 못해 켜지 않음" : "신호 없음");
}
// 확인할 것 제목은 문서마다 ###이나 ####일 수 있다. 다음 제목 전까지를 한 덩어리로 본다.
function checkRange(lines, start, end) {
  const at = lines.slice(start, end + 1).findIndex(line => /^#{3,4} 확인할 것/.test(line));
  if (at < 0) return null;
  const from = start + at;
  const stop = lines.slice(from + 1, end + 1).findIndex(line => /^#{1,4} /.test(line));
  const to = stop < 0 ? end : from + stop;
  // 제목만 있고 항목이 없으면 평가에 줄 것이 없다. 빠진 절과 같이 다룬다.
  return lines.slice(from + 1, to + 1).some(line => /^\s*(?:[-*]|\d+[.)])\s+\S/.test(line)) ? [from, to] : null;
}
function addScreenPattern({ config, context, request, type }) {
  const explicit = context.screen.pattern !== undefined;
  const sourceText = context.bundle.wholeTexts(["screen"]).join("\n");
  const { id, by, reason, notice } = patternFor({ setting: context.screen.pattern, source: sourceText, request, type });
  if (!id) return { id: null, by, status: "NOT_RUN", reason, ...(notice ? { notice } : {}) };
  let file;
  try { file = context.bundle.add(PATTERN_KIND, { repo: "design-system", path: PATTERN_DOC }, { inject: false }); }
  catch (error) {
    if (!(error instanceof BlockedError)) throw error;
    // 설정에 유형을 직접 적었는데 문서가 없으면 멈춘다. 신호로 고른 경우만 기록을 남기고 넘어간다(옛 정본 고정 버전 대응).
    if (explicit) throw new BlockedError("pattern_doc_missing", `화면 기본 구성 절(${id})을 설정했지만 고정된 디자인 버전에 ${PATTERN_DOC}가 없습니다.`);
    return { id, by, status: "NOT_RUN", reason: "화면 기본 구성을 전달하지 못함: 정본 문서 없음", notice: true };
  }
  const lines = linesOf(file.text);
  const missing = (sid, what) => new BlockedError("pattern_section_missing", `${PATTERN_DOC}에서 ${what}을 찾지 못했습니다(제목 형식 확인): ${sid}`);
  const main = sectionFor(lines, { heading: "## ", contains: `{#${id}}` });
  if (!main) throw missing(id, `절 {#${id}}`);
  const rows = [{ id, by, section: main }];
  for (const other of PATTERN_WITH[id] ?? []) {
    const section = sectionFor(lines, { heading: "## ", contains: `{#${other}}` });
    if (!section) throw missing(other, `함께 적용할 절 {#${other}}`);
    rows.push({ id: other, by: `${id} 선택 시 고정 규칙(함께 적용)`, section });
  }
  const limit = config.limits.contextChars, before = measureInput({ context, request, limit: Infinity }).chars;
  const sections = [], checks = [];
  for (const row of rows) {
    const [start, end] = row.section[0], check = checkRange(lines, start, end);
    if (!check) throw missing(row.id, `"확인할 것" 제목(### 또는 ####)과 그 아래 항목`);
    context.bundle.add(PATTERN_KIND, { repo: "design-system", path: PATTERN_DOC }, { ranges: row.section });
    context.bundle.add(PATTERN_CHECK_KIND, { repo: "design-system", path: PATTERN_DOC }, { ranges: [check] });
    checks.push(lines.slice(check[0], check[1] + 1).join("\n"));
    sections.push({ id: row.id, by: row.by, ranges: row.section, check_ranges: [check], sha256: sha256(lines.slice(start, end + 1).join("\n")) });
  }
  context.screenPatternCheck = `${checks.join("\n\n")}\n${PATTERN_NOTE}`;
  context.screenPatternNote = PRIORITY_NOTE;
  const after = measureInput({ context, request, limit: Infinity }).chars;
  if (after > limit) throw new BlockedError("context_too_large", `화면 기본 구성 절(${sections.map(row => row.id).join(", ")})을 넣으면 입력 상한(${limit}자)을 넘습니다(실제 ${after}자, 넣기 전 ${before}자). 자르지 않고 멈춥니다.`);
  return { id, by, status: "PASS", path: PATTERN_DOC, sections, chars: after - before };
}

// ---- 문구: UX 문구 규칙, 소개 문구 후보 절차, 제품 말투. 문구를 다루는 요청에만 원문 그대로 넣는다. ----

export const COPY_KIND = "copy-rule", INTRO_KIND = "copy-intro", VOICE_KIND = "voice";
const COPY_DOC = "docs/rules/ux-writing.md";
export const COPY_RULES = [
  { id: "tone", label: "UX 문구 말투", path: COPY_DOC, heading: "## 1. ", contains: "말투" },
  { id: "states", label: "UX 문구 상태별 틀", path: COPY_DOC, heading: "## 2. ", contains: "상태" },
  { id: "banned", label: "UX 문구 금지어", path: COPY_DOC, heading: "## 3. ", contains: "금지어" },
];
// 정식 규칙이 아니라 제안 문서의 한 절이다. 제목 번호와 역할 표가 있는지만 보고 본문 내용에는 기대지 않는다.
export const INTRO_RULE = { id: "intro", label: "소개 문구 절차(후보)", path: "docs/proposals/2026-12-ds-v2/content/design/content-design-system.md", heading: "#### A4-2.", contains: "" };

/** 규칙 절에서 제품별 근거 표와 근거·해결·알려진 미충족 같은 적용 기록, 검사 명령 줄을 뺀 줄 범위. 허용한 예외("Owner 결정 예외")는 규칙의 일부라 남긴다. 남긴 줄은 원문 그대로다. */
function ruleLines(lines, [start, end]) {
  const keep = [];
  let table = null, dropped = false;
  for (let index = start; index <= end; index += 1) {
    const line = lines[index];
    if (line.startsWith("|")) { table ??= line.split("|")[1].trim() === "근거" ? "record" : "rule"; if (table === "rule") keep.push(index); continue; }
    table = null;
    if (/^- (?:\*\*)?(?:근거|해결|알려진 미충족)|^- `\[grep\]`/.test(line)) dropped = true; else if (!/^\s+\S/.test(line)) dropped = false;
    if (!dropped && line.trim() !== "") keep.push(index);
  }
  // 빈 줄만 사이에 둔 줄은 한 덩어리로 묶는다.
  return keep.reduce((ranges, index) => { const last = ranges.at(-1); if (last && lines.slice(last[1] + 1, index).every(line => line.trim() === "")) last[1] = index; else ranges.push([index, index]); return ranges; }, []);
}

/** 문구 자료를 넣고 무엇을 왜 넣거나 넣지 않았는지 돌려준다. 정본이 없거나 상한을 넘으면 이유를 남긴다. 제품 설정에 직접 적은 말투 자료를 넣지 못하면 멈춘다. */
function addCopy({ config, context, request, add }) {
  const { copy, bundle, product, screen } = context;
  if (!copy.on) return;
  const limit = config.limits.contextChars, size = () => measureInput({ context, request, limit: Infinity }).chars, voices = product.voice ?? [];
  if (!Array.isArray(voices)) block("config_invalid", "voice는 목록이어야 합니다.");
  const had = bundle.documents().length;
  for (const source of voices) if (!hasBody(bundle.add(VOICE_KIND, source, { inject: false }).text, "policy")) block("voice_missing", `제품 말투·용어 자료에 내용이 없습니다: ${source.path}`);
  for (const source of voices) add(VOICE_KIND, source);
  copy.voice = bundle.documents([VOICE_KIND]).length > 0 ? "given" : "none";
  if (bundle.documents().length > had && size() > limit) block("context_too_large", `제품 말투·용어 자료를 넣으면 입력 상한(${limit}자)을 넘습니다(${size()}자). 자르지 않고 멈춥니다.`);
  const plainStates = screen.states.length === 1 && screen.states[0] === "default" && context.content.states.length === 0;
  const put = (kind, rule, { by, pick = (_, range) => [range] }) => {
    const row = { id: rule.id, label: rule.label, path: rule.path, by }, absent = reason => ({ ...row, status: "NOT_RUN", reason });
    let file;
    try { file = bundle.add(kind, { repo: "design-system", path: rule.path }, { inject: false }); } catch (error) { if (!(error instanceof BlockedError)) throw error; return absent("정본 문서 없음"); }
    const lines = linesOf(file.text), found = sectionFor(lines, rule), ranges = found && pick(lines, found[0]);
    const body = ranges?.map(([start, end]) => lines.slice(start, end + 1).join("\n")).join("\n") ?? "";
    if (!hasBody(body, "policy") || (kind === INTRO_KIND && !body.split("\n").some(line => TABLE_SEP.test(line.trim())))) return absent("정본에 이 절이나 표가 없음");
    const already = bundle.documents().some(doc => doc.label === `${path.basename(config.designSystem.repo)}:${rule.path}` && !doc.partial);
    if (!already && size() + body.length + 20 * ranges.length > limit) return absent("글자 수 상한을 넘어 넣지 못함");
    bundle.add(kind, { repo: "design-system", path: rule.path }, { ranges });
    return { ...row, status: "PASS", reason: already ? "이미 자료에 있음" : null, sha: file.sha, ranges, sha256: sha256(body), chars: body.length };
  };
  copy.sections = COPY_RULES.map(rule => rule.id === "states" && plainStates ? { id: rule.id, label: rule.label, path: rule.path, status: "SKIPPED", reason: "화면에 기본 상태만 있음" } : put(COPY_KIND, rule, { by: copy.reason, pick: ruleLines }));
  if (copy.intro.on) copy.sections.push(put(INTRO_KIND, INTRO_RULE, { by: "surface" }));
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

/** 제작·수정에는 관점의 이름과 질문만 준다. 결함 신호와 해결 방법은 평가의 기준이라 미리 알려 주지 않는다. */
export const lensQuestions = context => (context.lenses?.rows ?? []).map(([name, question]) => `- ${name}: ${question}`).join("\n");

export function collectKnowledge({ config, context, request, externalRoot }) {
  const { bundle, omitted, blind } = context, type = context.requestType.value;
  // 외부 전문 지침은 설정을 켰을 때만 읽는다. 꺼져 있으면 원문도 설정 검사도 하지 않는다.
  context.external = null;
  // 설정 칸이 있는데 참·거짓이 아니면(예: "true", 1) 조용히 꺼지지 않고 멈춘다.
  if (config.externalGuidance !== undefined && typeof config.externalGuidance?.enabled !== "boolean") block("config_invalid", "externalGuidance.enabled는 true 또는 false입니다.");
  if (config.externalGuidance?.enabled === true) {
    try {
      const settings = checkExternalSettings({ config, screen: context.screen, requestType: type });
      context.external = { loaded: loadExternal({ root: externalRoot }), targetChars: settings.targetChars };
    } catch (error) {
      if (error instanceof ExternalError) block(error.code, error.message);
      throw error;
    }
  }
  // 설정 오류는 멈춘다. 그림 읽기 실패는 아래에서 글만 보내고 이유를 남긴다.
  context.references = { max: caseImageLimit(config), delivered: [], unavailable: [], held: [], skipped: [] };
  context.lenses = readReviewLenses();
  const add = (kind, source) => {
    const reason = leaveOut(kind, source, { type, screenId: context.screenId, blind });
    if (reason) omitted.push(omission(context.reader, kind, source, reason)); else bundle.add(kind, source);
  };
  const before = bundle.documents().length;
  const screenText = bundle.documents(["screen"]).map(doc => doc.text).join("\n");
  for (const source of config.designRefs ?? []) add("design-rule", source);
  for (const source of config.skillRefs ?? []) add("skill", source);
  // 필수 규칙을 먼저 넣는다. §10.3은 강약 규칙과 겹치므로, 나중에 넣는 강약 절은 이미 있다고 보고 두 번 싣지 않는다.
  context.requiredRules = addRequiredRules({ config, context, request, type });
  context.screenPattern = addScreenPattern({ config, context, request, type });
  // 사례는 참고 자료다. 판단 기준을 먼저 넣고 남은 자리에 넣는다.
  context.expression = addExpressionRules({ config, context, request });
  context.expert = addExpertRules({ config, context, request });
  addCopy({ config, context, request, add });
  let experience = { status: "SKIPPED", reason: "case_index_not_configured", selected: [], rejected: [] };
  if (config.caseIndex) {
    try {
      const index = bundle.add("case-index", config.caseIndex, { inject: false });
      const rows = parseCaseIndex(index.text);
      if (rows === null) experience = { ...experience, status: "NOT_RUN", reason: "case_index_format_unknown" };
      else {
        const picked = pickCases(rows, {
          productNames: [context.productId, ...context.product.name.expected, ...(context.product.caseNames ?? [])],
          text: `${request}\n${context.screenId}\n${screenText}`, requestText: request, blind,
          screens: [context.screenId, ...(context.screen.caseNames ?? [])], ...(type === "partial" ? { limit: 1, principles: false } : { defaults: true }),
        });
        const kept = [], droppedHere = [];
        for (const item of picked.selected) {
          const source = { repo: config.caseIndex.repo, ref: config.caseIndex.ref, path: path.posix.join(path.posix.dirname(config.caseIndex.path), item.file) };
          const other = item.scope === "other_product", file = bundle.add("case", source, { inject: false });
          const ranges = other ? principleRanges(file.text) : null, chars = ranges ? ranges.reduce((sum, [at]) => sum + linesOf(file.text)[at].length, 0) + 30 : file.text.length;
          const reason = other && ranges === null ? "principle_fields_missing" : measureInput({ context, request, limit: Infinity }).chars + chars > config.limits.contextChars ? "over_char_limit" : null;
          if (reason) { picked.rejected.push({ file: item.file, reason, chars }); droppedHere.push(reason); continue; }
          // 화면 자료 표(경로·해시·허용 칸)는 그림 선택에만 쓰고 제작 AI 요청문의 글에서는 뺀다. 글자를 줄이고 경로를 노출하지 않는다.
          const withoutAssets = other ? null : caseTextRanges(file.text);
          bundle.add(other ? "case-principle" : item.basis === "same_product_default" ? "case-adopted" : "case", source, other ? { ranges } : { ranges: withoutAssets });
          kept.push(Object.assign(item, { path: file.path, sha: file.sha, sha256: sha256(file.text), chars }));
          // 그림은 글을 넣은 채택 사례에만, 남은 장수 안에서 붙인다. 글은 그대로 두고 그림만 막힐 수 있다.
          if (!other && context.references.max <= context.references.delivered.length && parseScreenAssets(file.text) !== null) {
            context.references.held.push({ case: item.file, reason: "over_limit" });
          }
          if (!other && context.references.max > context.references.delivered.length) {
            const row = rows.find(candidate => candidate.file === item.file);
            let images;
            try {
              images = caseImagesFor({ reader: context.reader, caseSource: source, casePath: source.path, file, row, item, context, max: context.references.max - context.references.delivered.length, here: [context.screenId, ...(context.screen.caseNames ?? [])].map(nameKey) });
            } catch (error) {
              // 그림 읽기 오류는 글 전달을 막지 않는다. 그림만 못 주었다고 남긴다.
              images = { status: "applied", reason: null, delivered: [], unavailable: [{ case: item.file, reason: `read_error:${error.code ?? "error"}` }], held: [] };
            }
            if (images.status === "applied") {
              for (const image of images.delivered) addDelivered(context.references, image);
              context.references.unavailable.push(...images.unavailable);
              context.references.held.push(...images.held);
            } else if (images.status === "not_applied" && images.reason !== "no_asset_table") context.references.skipped.push({ case: item.file, reason: images.reason });
          }
        }
        picked.selected = kept;
        const found = picked.selected.length > 0;
        // 맞는 사례가 있었는데 전부 글자 수 상한으로 빠졌을 때만 상한 이유를 적는다. 그 밖의 이유나 사례가 없는 경우는 그대로 no_matching_case다.
        const byLimit = !found && droppedHere.length > 0 && droppedHere.every(reason => reason === "over_char_limit");
        experience = { status: found ? "PASS" : "SKIPPED", reason: found ? null : byLimit ? "over_char_limit" : "no_matching_case", ...picked };
      }
    } catch (error) {
      if (!(error instanceof BlockedError)) throw error;
      // 사례는 참고 자료라 못 읽어도 제작을 막지 않는다. 대신 "사례 없음"으로 적지도 않는다.
      experience = { status: "NOT_RUN", reason: error.code, selected: [], rejected: [] };
    }
  }
  // 뺀 답이 다른 항목이나 자동으로 넣는 기준으로 한 줄이라도 들어왔으면 미노출 시험이 아니다. 다른 파일에 복사된 글은 전체가 같을 때만 찾는다.
  // 소개 절은 기존 자료가 모두 들어간 뒤에 넣는다(자리를 먼저 빼앗지 않게).
  context.expert = addIntroRules({ config, context, request });
  // 파일로 주는 절도 제작 AI가 읽는 자료다. 요청문에 넣은 것과 같이 본다.
  const readable = context.expertFiles?.length > 0 ? bundle.fork() : bundle;
  for (const file of context.expertFiles ?? []) readable.add(EXPERT_KIND, { repo: "design-system", path: file.path }, { ranges: file.ranges });
  const flat = value => value.replace(/\s+/g, ""), given = readable.documents().map(doc => flat(doc.text));
  const leaked = omitted.find(item => item.reason === "blind_test" && (readable.given(...item.at) || (flat(item.text) !== "" && given.some(text => text.includes(flat(item.text))))));
  if (leaked) block("blind_test_leaked", `미노출 시험에서 빼야 할 자료가 다른 항목으로 들어갑니다: ${leaked.label}`);
  // 소개 화면은 평가 자료를 따로 둔다. 제작 요청문의 남은 자리와 상관없이 평가에 실제로 싣는 글자로 한도를 센다. 다른 화면은 null이고 예전 그대로다.
  context.evaluation = isIntroBuild(context, request) ? { bundle: bundle.fork(), rows: [] } : null;
  return { experience, expression: context.expression, expert: context.expert, added: bundle.documents().length - before };
}

/** 넣는 자료의 전체 글자 수. 상한을 넘으면 몰래 자르지 않고 멈춘다. */
export function measureInput({ context, request, limit }) {
  const documents = context.bundle.documents();
  const colorChars = colorTable(context.colors, context.product.modes).length, lensChars = lensQuestions(context).length, contractChars = contractBlock(context.content).length, dataChars = dataBlock(context.data?.fields).length, tocChars = (context.expertToc ?? "").length;
  // 외부 지침 블록은 실행 중 가장 큰 크기만큼 미리 잡아 둔다. 뒤늦은 움직임 절이 이 몫을 함께 본다.
  const chars = (context.externalChars ?? 0) + documents.reduce((sum, doc) => sum + doc.text.length, 0) + colorChars + lensChars + contractChars + dataChars + tocChars + request.length;
  const detail = { chars, limit, files: [{ label: "(색 표)", chars: colorChars }, ...(lensChars > 0 ? [{ label: "(만들기 전 질문)", chars: lensChars }] : []), ...(contractChars > 0 ? [{ label: "(콘텐츠 계약)", chars: contractChars }] : []), ...(dataChars > 0 ? [{ label: "(나쁜 값)", chars: dataChars }] : []), ...(tocChars > 0 ? [{ label: "(전문 지식 파일 목차)", chars: tocChars }] : []), ...documents.map(doc => ({ label: doc.label, kinds: doc.kinds, partial: doc.partial, chars: doc.text.length }))] };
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

// ---- 전문 제작 지식(craft.md): 작업 종류에 맞는 절만 제작·수정 요청문에 넣는다. 평가에는 넣지 않는다. ----

export const CRAFT_FILE = fileURLToPath(new URL("../../skills/design/references/craft.md", import.meta.url));
/** 호출 한 번에 더하는 전문 지식 글의 상한(요청문 전체 아님, 이 블록의 글자 수). 바꾸면 시험도 함께 본다. */
export const CRAFT_CHAR_LIMIT = 1800;
// 절 이름은 craft.md의 "## " 제목과 같다. 시험이 이 목록을 확인한다.
export const CRAFT_TITLES = {
  common: "공통 판단", hierarchy: "위계와 배치·글자와 정보 밀도", finish: "마감: 정렬과 아이콘과 모서리",
  finishLate: "마감: 글자를 담는 상자와 불리한 내용", motion: "움직임과 상태 전환", trim: "덜어 내기", fix: "고치는 순서",
  intro: "소개 화면",
};

/** craft.md를 제목별 본문으로 나눈다. 읽지 못하면 null이고 제작을 막지 않는다(기록에 이유를 남긴다). */
export function readCraft(file = CRAFT_FILE) {
  try {
    const text = fs.readFileSync(file, "utf8"), lines = linesOf(text), sections = new Map();
    let title = null, body = [];
    const flush = () => { if (title !== null) sections.set(title, body.join("\n").trim()); };
    for (const line of lines) {
      const heading = line.match(/^## (.+)$/);
      if (heading) { flush(); title = heading[1].trim(); body = []; } else if (title !== null) body.push(line);
    }
    flush();
    const missing = Object.values(CRAFT_TITLES).filter(name => !sections.has(name));
    if (missing.length > 0) return { status: "NOT_RUN", reason: `절을 찾지 못함: ${missing.join(", ")}`, sha256: null, sections };
    return { status: "PASS", reason: null, sha256: sha256(text), sections };
  } catch { return { status: "NOT_RUN", reason: "파일을 읽지 못함", sha256: null, sections: new Map() }; }
}

/**
 * 작업 종류별로 넣을 절을 고른다. 기존 판별 값만 쓴다(요청 유형, 움직임 사실, 개선 목표).
 * - 부분 수정: 아무것도 넣지 않는다.
 * - 제작(새 화면·전면 개선): 공통·위계·마감·덜어 내기. 덜어 내기는 설계 문안에 없던 절이라 따로 적는다.
 * - 움직임이 있거나 요청됨: 움직임 절(제작·수정 모두).
 * - 수정이고 개선 목표가 있음: 고치는 순서와 글자·불리한 내용 마감.
 * 평가 호출에는 이 함수를 쓰지 않는다.
 */
export function craftPlan({ mode, requestType, motion = false, goal = false, intro = false, file = null }) {
  if (requestType === "partial") return { keys: [], reason: "partial" };
  const keys = [];
  if (mode === "produce") keys.push("common", "hierarchy", "finish", "finishLate", "trim");
  if (mode === "revise" && goal) keys.push("fix", "finishLate");
  if (motion && (mode === "produce" || goal)) keys.push("motion");
  // 소개 화면 절은 먼저 전부 더해 본다. 상한을 넘으면 덜 필요한 finishLate 하나와 바꾼다(글자 수는 실제 블록으로 잰다).
  let replaced = null;
  if (mode === "produce" && intro) {
    const full = keys.flatMap(key => (key === "finishLate" ? ["finishLate", "intro"] : [key]));
    const fits = file?.status !== "PASS" || craftText({ plan: { keys: full }, file }).length <= CRAFT_CHAR_LIMIT;
    if (fits) keys.splice(0, keys.length, ...full);
    else { keys.splice(0, keys.length, ...keys.map(key => (key === "finishLate" ? "intro" : key))); replaced = "finishLate"; }
  }
  const reason = keys.length === 0 ? (mode === "revise" ? "no_goal" : "none") : mode;
  return { keys: [...new Set(keys)], reason, replaced };
}

/** 고른 절을 글로 만든다. 상한 검사는 하지 않는다(상한을 재는 쪽이 판단한다). */
function craftText(craft) {
  const parts = craft.plan.keys.map(key => `## ${CRAFT_TITLES[key]}\n${craft.file.sections.get(CRAFT_TITLES[key])}`);
  return ["<전문 제작 판단>", "아래는 금지 목록이 아니라 만들거나 고치면서 답할 질문이다. 정본과 부딪치면 정본이 우선이다. 답은 적어 내지 않는다.", ...parts, "</전문 제작 판단>"].join("\n\n");
}

/** 고른 절을 한 블록으로 만든다. 상한을 넘으면 몰래 자르지 않고 멈춘다(코드 오류). */
export function craftBlock(craft) {
  if (!craft || craft.plan.keys.length === 0 || craft.file?.status !== "PASS") return "";
  const text = craftText(craft);
  if (text.length > CRAFT_CHAR_LIMIT) throw new Error(`craft_block_over_limit:${text.length}`);
  return text;
}

/** 실행 기록에 남기는 전문 지식 선택. 글 본문은 담지 않고 절의 해시와 글자 수만 남긴다. */
export function craftRecord(craft, { step, version }) {
  const chars = craftBlock(craft).length;
  return {
    step, version, mode: craft.mode, reason: craft.plan.reason, keys: craft.plan.keys, replaced: craft.plan.replaced ?? null, chars,
    file: craft.file.status === "PASS" ? { path: "skills/design/references/craft.md", sha256: craft.file.sha256, status: "PASS" } : { status: craft.file.status, reason: craft.file.reason },
    sections: craft.plan.keys.map(key => ({ id: key, sha256: sha256(craft.file.sections?.get(CRAFT_TITLES[key]) ?? ""), chars: (craft.file.sections?.get(CRAFT_TITLES[key]) ?? "").length })),
  };
}

// ---- 승인 화면 그림: 채택 사례의 '## 화면 자료' 표에서 내부 승인·허용·가상 그림만 제작·수정 AI에 준다 ----

export const SCREEN_ASSET_HEAD = "## 화면 자료";
export const SCREEN_ASSET_COLUMNS = ["파일", "sha256", "화면 폭", "데이터", "구분", "AI 전달"];
export const CASE_IMAGE_MAX_BYTES = 1024 * 1024;
export const CASE_IMAGE_MAX_EDGE = 2576;
export const CASE_IMAGE_DEFAULT_MAX = 2;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 사례 글에서 화면 자료 절을 뺀 줄 구간. 절이 없으면 null(전체를 그대로 넣는다). */
export function caseTextRanges(text) {
  const lines = linesOf(text);
  const head = lines.findIndex(line => line.trim() === SCREEN_ASSET_HEAD);
  if (head === -1) return null;
  const end = lines.findIndex((line, index) => index > head && /^#{1,2}[ \t]/.test(line));
  const stop = end === -1 ? lines.length : end;
  return [...(head > 0 ? [[0, head - 1]] : []), ...(stop < lines.length ? [[stop, lines.length - 1]] : [])];
}

/** '## 화면 자료' 절의 표. 절이 없으면 null, 열 이름이 다르면 status "format"이다. */
export function parseScreenAssets(markdown) {
  const lines = linesOf(markdown);
  const head = lines.findIndex(line => line.trim() === SCREEN_ASSET_HEAD);
  if (head === -1) return null;
  const end = lines.findIndex((line, index) => index > head && /^#{1,2}[ \t]/.test(line));
  const body = lines.slice(head + 1, end === -1 ? lines.length : end);
  const tableAt = body.findIndex(line => /^\s*\|/.test(line));
  if (tableAt === -1) return { status: "format", rows: [] };
  const cells = line => line.trim().slice(1, -1).split("|").map(cell => cell.trim());
  const header = cells(body[tableAt]);
  if (header.length !== SCREEN_ASSET_COLUMNS.length || header.some((cell, index) => cell !== SCREEN_ASSET_COLUMNS[index])) return { status: "format", rows: [] };
  const rows = [];
  for (let index = tableAt + 1; index < body.length && /^\s*\|/.test(body[index]); index += 1) {
    if (/^\|(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*$/.test(body[index].trim())) continue;
    const row = cells(body[index]);
    rows.push(row.length === SCREEN_ASSET_COLUMNS.length ? Object.fromEntries(SCREEN_ASSET_COLUMNS.map((name, at) => [name, row[at]])) : { broken: true });
  }
  return { status: "PASS", rows };
}

/** 실행 전체에서 그림 이름을 ref-1.png부터 이어 붙인다. 같은 이름이 이미 있으면 멈춘다(덮어쓰기 방지). */
export function addDelivered(references, image) {
  const name = `ref-${references.delivered.length + 1}.png`;
  if (references.delivered.some(item => item.name === name)) block("reference_name_collision", `그림 이름이 겹칩니다: ${name}`);
  references.delivered.push({ ...image, name });
}

/** PNG 서명, 크기, 긴 변, 해시를 본다. 줄이거나 바꾸지 않고 거절한다. */
export function checkCaseImage(bytes, expectedSha256) {
  if (!Buffer.isBuffer(bytes)) return { reason: "missing_or_not_regular_file" };
  if (bytes.length > CASE_IMAGE_MAX_BYTES) return { reason: "too_large_bytes" };
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE) || bytes.subarray(12, 16).toString("latin1") !== "IHDR") return { reason: "not_png" };
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (width < 1 || height < 1 || Math.max(width, height) > CASE_IMAGE_MAX_EDGE) return { reason: "too_large_edge" };
  if (sha256(bytes) !== String(expectedSha256).toLowerCase()) return { reason: "sha256_mismatch" };
  return { reason: null, width, height };
}

/** 최대 장수 설정. 0 이상의 정수만 받는다. 잘못된 값은 명확한 오류로 멈춘다. */
export function caseImageLimit(config) {
  const value = config.caseImages?.maxPerCall ?? CASE_IMAGE_DEFAULT_MAX;
  if (!Number.isInteger(value) || value < 0) block("config_invalid", "caseImages.maxPerCall은 0 이상의 정수여야 합니다.");
  return value;
}

/**
 * 채택 사례 한 건의 그림을 고른다. 조건이 안 맞으면 "not_applied"(기록하지 않음)이다.
 * 조건: 같은 제품, 채택 분류(Use Case·Pattern), "나온 화면"이 있고 이번 화면이 아님, 부분 수정이 아님.
 * 그림 한 장이라도 막히면 글만 보내고 unavailable에 이유를 남긴다. 실행은 막지 않는다.
 */
export function caseImagesFor({ reader, caseSource, casePath, file, row, item, context, max, here }) {
  const origins = (row.screen ?? "").split(",").map(value => value.trim()).filter(value => value !== "" && value !== "-");
  const eligible = [
    [context.requestType.value === "partial", "partial"],
    [item.scope !== "same_product", "not_same_product"],
    [!/^(?:use case|pattern)/i.test(row.group ?? ""), "not_adopted"],
    [origins.length === 0, "screen_unknown"],
    [origins.some(origin => here.includes(origin.toLowerCase().replace(/[\s`]+/g, ""))), "same_screen"],
  ].find(([failed]) => failed);
  if (eligible) return { status: "not_applied", reason: eligible[1], delivered: [], unavailable: [], held: [] };
  const parsed = parseScreenAssets(file.text);
  if (parsed === null) return { status: "not_applied", reason: "no_asset_table", delivered: [], unavailable: [], held: [] };
  if (parsed.status === "format") return { status: "applied", reason: null, delivered: [], unavailable: [{ case: item.file, reason: "table_format" }], held: [] };
  const delivered = [], unavailable = [], held = [];
  const policy = [["데이터", "가상"], ["구분", "내부 승인"], ["AI 전달", "허용"]];
  for (const entry of parsed.rows) {
    if (delivered.length >= max) { held.push({ case: item.file, reason: "over_limit" }); continue; }
    const failed = (entry.broken && "row_broken") || policy.find(([column, allowed]) => entry[column] !== allowed)?.[0];
    if (failed) { unavailable.push({ case: item.file, reason: failed === "row_broken" ? failed : `not_allowed:${failed}` }); continue; }
    const relative = entry["파일"];
    if (typeof relative !== "string" || path.posix.isAbsolute(relative) || relative.split("/").includes("..") || !/^assets\/[^/]+\/[A-Za-z0-9._-]+\.png$/.test(relative)) {
      unavailable.push({ case: item.file, reason: "path_invalid" }); continue;
    }
    if (!/^[0-9a-fA-F]{64}$/.test(entry.sha256 ?? "")) { unavailable.push({ case: item.file, reason: "sha256_invalid" }); continue; }
    const assetPath = path.posix.join(path.posix.dirname(casePath), relative);
    const bytes = reader.readBinary({ repo: caseSource.repo, ref: caseSource.ref, path: assetPath }, "case-image");
    const checked = checkCaseImage(bytes, entry.sha256);
    if (checked.reason) { unavailable.push({ case: item.file, reason: checked.reason }); continue; }
    delivered.push({ bytes, sha256: entry.sha256.toLowerCase(), width: checked.width, height: checked.height, case: item.file, path: assetPath });
  }
  return { status: "applied", reason: null, delivered, unavailable, held };
}
