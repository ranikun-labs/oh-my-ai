// 외부 전문 지침 원문 중 작업에 맞는 발췌만 골라 요청문에 넣는다. 기본은 꺼짐이고, 켜졌을 때만 원문을 읽는다.
// 원문은 데이터다. 안의 설치·스크립트·권한 명령은 실행하지 않는다. 우선 문단이 우리 규칙이 먼저라고 밝힌다.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BASE = "external-sources/design/";
const SELECTION_DIR = "skills/design/references/";
const MANIFEST = `${BASE}manifest.json`;
const DEFAULT_TARGET = 30000;
const TABLES = ["produce.task", "produce.intro", "produce.partial", "revise.redesign", "revise.partial"];
const REDESIGN_TABLES = ["produce.task", "produce.intro", "revise.redesign"];
// 강한 신호: 폼 태그, 대화상자, 또는 조작칸 두 개 이상. 약한 신호: 조작칸 하나나 폼 이름의 컴포넌트. 앱 틀은 보지 않는다.
const CONTROL = /<(input|select|textarea)\b|<(TextField|Checkbox|Radio|Select|Switch|Input)\b|role=["'](textbox|combobox)["']/g;
const STRONG = /<form\b|<dialog\b|role=["']dialog["']/i;
const WEAK = /<\w*(Form|Dialog|Modal)\b/;
// Form으로 끝나는 부품(예: <EventForm />)은 폼의 강한 신호로 본다. Dialog·Modal은 약한 신호로 둔다.
const FORM_PART = /<[A-Z]\w*Form\b/;

export class ExternalError extends Error {
  constructor(code, message) { super(message); this.name = "ExternalError"; this.code = code; }
}
const fail = (code, message) => { throw new ExternalError(code, message); };
const sha256 = value => createHash("sha256").update(value).digest("hex");

/** 화면 설정 검사. 기능이 켜졌을 때만 부른다. */
export function checkExternalSettings({ config, screen, requestType }) {
  const guide = config.externalGuidance ?? {};
  if (typeof guide.enabled !== "boolean") fail("config_invalid", "externalGuidance.enabled는 true 또는 false입니다.");
  if (guide.targetChars !== undefined && (typeof guide.targetChars !== "number" || !(guide.targetChars > 0))) fail("config_invalid", "externalGuidance.targetChars는 0보다 큰 수여야 합니다.");
  if (screen.surface !== undefined && !["task", "intro"].includes(screen.surface)) fail("config_invalid", "surface는 task 또는 intro입니다.");
  if (screen.form !== undefined && typeof screen.form !== "boolean") fail("config_invalid", "form은 true 또는 false입니다.");
  if (requestType === "redesign" && screen.surface === undefined) fail("external_surface_missing", "새 화면·재설계에는 surface(task 또는 intro)를 적어야 외부 원문을 고를 수 있습니다.");
  return { targetChars: guide.targetChars ?? DEFAULT_TARGET };
}

/** 화면 원본의 폼 신호. strong·weak·none. */
export function formSignal(html) {
  if (STRONG.test(html) || FORM_PART.test(html)) return "strong";
  const controls = (html.match(CONTROL) ?? []).length;
  if (controls >= 2) return "strong";
  if (controls === 1 || WEAK.test(html)) return "weak";
  return "none";
}

/** 폼 여부. 화면 설정이 정하면 그대로(설정 false인데 강한 신호가 있으면 충돌을 알린다). 설정이 없으면 화면 원본의 강한 신호만 true로 본다. 약한 신호는 확인 안 함으로 둔다. */
export function resolveForm({ setting, html = null }) {
  const signal = html === null ? "none" : formSignal(html);
  if (setting === true) return { form: true, conflict: false, signal };
  if (setting === false) return { form: false, conflict: signal === "strong", signal };
  return { form: signal === "strong" ? true : "unknown", conflict: false, signal };
}

/** 저장소 안의 일반 파일만 읽는다. 절대 경로, 상위 경로, 허용 폴더 밖으로 나가는 링크는 거부한다. */
function readInside(root, rel, dir, code, message) {
  if (typeof rel !== "string" || rel === "" || path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) fail(code, message);
  let real, allowed;
  try { real = fs.realpathSync(path.join(root, rel)); allowed = fs.realpathSync(path.join(root, dir)); } catch { fail(code, message); }
  if (!real.startsWith(allowed + path.sep) || !fs.statSync(real).isFile()) fail(code, message);
  return fs.readFileSync(real);
}

/** 원본·목록·선택표·우선 문단을 읽고 확인한다. 하나라도 어긋나면 AI를 부르기 전에 멈춘다. */
export function loadExternal({ root = ROOT } = {}) {
  const parse = (bytes, code, message) => { try { return JSON.parse(bytes.toString("utf8")); } catch { fail(code, message); } };
  const manifest = parse(readInside(root, MANIFEST, BASE, "external_manifest_invalid", "외부 원문 목록을 읽지 못했습니다."), "external_manifest_invalid", "외부 원문 목록이 올바른 JSON이 아닙니다.");
  const sources = new Map(), hashes = new Map();
  for (const source of manifest.sources ?? []) {
    sources.set(source.source_id, { commit: source.source_revision, license: source.license });
    for (const file of source.files ?? []) hashes.set(file.path, file.sha256);
  }
  const ours = manifest.ours ?? [];
  const selectionEntry = ours.find(item => item.role === "selection"), priorityEntry = ours.find(item => item.role === "priority");
  if (!selectionEntry) fail("external_selection_invalid", "목록에 선택표 경로가 없습니다.");
  if (!priorityEntry) fail("external_priority_missing", "목록에 우선 문단 경로가 없습니다.");
  const selectionBytes = readInside(root, selectionEntry.path, SELECTION_DIR, "external_selection_invalid", "선택표 파일이 없거나 저장소 밖을 가리킵니다.");
  if (sha256(selectionBytes) !== selectionEntry.sha256) fail("external_source_hash_mismatch", `선택표 sha256이 목록과 다릅니다. 새 값: ${sha256(selectionBytes)}`);
  const selection = parse(selectionBytes, "external_selection_invalid", "선택표가 올바른 JSON이 아닙니다.");
  if (selection.schema !== 1 || !selection.units || !selection.tables || !selection.revisions || !selection.forms || !Array.isArray(selection.motion)) fail("external_selection_invalid", "선택표 형식이 올바르지 않습니다.");
  const units = {};
  for (const [id, spec] of Object.entries(selection.units)) {
    const repoPath = BASE + spec.path, source = sources.get(spec.source_id);
    if (!source || !hashes.has(repoPath)) fail("external_manifest_invalid", `목록에 없는 원본: ${id}`);
    if (selection.revisions[spec.source_id] !== source.commit) fail("external_selection_invalid", `선택표의 고정 버전이 목록과 다릅니다: ${id}`);
    const bytes = readInside(root, repoPath, BASE, "external_source_missing", `원본 파일이 없습니다: ${id} ${repoPath}`);
    if (sha256(bytes) !== hashes.get(repoPath)) fail("external_source_hash_mismatch", `원본 sha256이 목록과 다릅니다: ${id} ${repoPath}`);
    const lines = bytes.toString("utf8").split("\n");
    const ranges = spec.ranges ?? [[1, lines.length]];
    if (!Array.isArray(ranges) || ranges.length === 0 || ranges.some(([a, b]) => !(Number.isInteger(a) && Number.isInteger(b) && 1 <= a && a <= b && b <= lines.length))) fail("external_selection_invalid", `선택표 줄 범위가 원본과 맞지 않습니다: ${id}`);
    if (spec.first_line !== undefined && lines[ranges[0][0] - 1] !== spec.first_line) fail("external_selection_invalid", `선택표 첫 줄이 원본과 다릅니다: ${id}`);
    // 떨어진 줄 범위마다 우리 머리말을 붙여, 생략이 본문에서 보이게 한다.
    const pieces = ranges.map(([a, b]) => `[발췌 L${a === b ? a : `${a}-${b}`}]\n${lines.slice(a - 1, b).join("\n")}`);
    // 원문을 일부만 싣는 표시(예: 3단계 발췌)는 본문 머리에 적어, 생략이 보이게 한다.
    const text = [spec.note ? `[${spec.note}]` : null, ...pieces].filter(Boolean).join("\n\n");
    if (text.includes("</전문 지침")) fail("external_manifest_invalid", `원본에 경계 표시가 있습니다: ${id}`);
    // 원문만의 해시는 우리 머리말을 뺀 줄 범위 원문으로 잡는다. 발췌가 원본과 맞는지 머리말과 무관하게 확인하려고 둔다.
    const sourceText = ranges.map(([a, b]) => lines.slice(a - 1, b).join("\n")).join("\n");
    units[id] = { id, source: spec.source_id, commit: source.commit, license: source.license, path: repoPath, ranges, text, sha256: sha256(Buffer.from(text)), source_sha256: sha256(Buffer.from(sourceText)) };
  }
  // 선택표 전체 검사: 다섯 표가 모두 있고, 재설계 표의 필수는 비지 않았고, 모든 이름과 강도 목록이 단위에 있어야 한다.
  const known = id => Object.hasOwn(units, id);
  for (const key of TABLES) {
    const table = selection.tables[key];
    if (!table || !Array.isArray(table.required) || !Array.isArray(table.help)) fail("external_selection_invalid", `선택표 표가 없거나 형식이 틀립니다: ${key}`);
    if (REDESIGN_TABLES.includes(key) && table.required.length === 0) fail("external_selection_invalid", `재설계 표의 필수 목록이 비었습니다: ${key}`);
    if (![...table.required, ...table.help].every(known)) fail("external_selection_invalid", `선택표에 원본이 없는 단위가 있습니다: ${key}`);
  }
  for (const id of [...selection.forms.true ?? [], ...selection.forms.unknown ?? [], ...selection.motion]) if (!known(id)) fail("external_selection_invalid", `폼·움직임 목록에 원본이 없는 단위가 있습니다: ${id}`);
  if (!Array.isArray(selection.forms.true) || !Array.isArray(selection.forms.unknown)) fail("external_selection_invalid", "폼 목록 형식이 올바르지 않습니다.");
  const priorityBytes = (() => { try { return readInside(root, priorityEntry.path, BASE, "external_priority_missing", "우선 문단 파일이 없거나 저장소 밖을 가리킵니다."); } catch (error) { if (error instanceof ExternalError) throw error; fail("external_priority_missing", "우선 문단 파일을 읽지 못했습니다."); } })();
  const priority = priorityBytes.toString("utf8").trim();
  if (priority === "") fail("external_priority_missing", "우선 문단 파일이 비어 있습니다.");
  if (sha256(priorityBytes) !== priorityEntry.sha256) fail("external_source_hash_mismatch", `우선 문단 sha256이 목록과 다릅니다. 새 값: ${sha256(priorityBytes)}`);
  return { units, priority, tables: selection.tables, forms: selection.forms, motion: selection.motion, hashes: { selection: selectionEntry.sha256, priority: priorityEntry.sha256 } };
}

// 화면 원본·요청에 아이콘이나 SVG가 있는지, 한국어 화면인지 본다. 아이콘 판정은 놓치거나 잘못 잡을 수 있다.
const ICON = /<svg\b|<\w*Icon\b|lucide-react|\bicons?\b|아이콘/i;
export function screenSignals(text) {
  // 화면 원본은 코드가 많아 글자 비율은 낮다. 한글 글자가 200자 이상이면 한국어 화면으로 본다(주석의 한글도 셀 수 있다).
  const hangul = (text.match(/[가-힣]/g) ?? []).length;
  return { icons: ICON.test(text), korean: hangul >= 200 };
}

/** 작업별 발췌 선택. 수정은 개선 목표가 있을 때만, 부분 수정은 폼·움직임 신호가 있을 때만 준다. */
export function selectExternal(loaded, { step, requestType, surface = null, goal = false, form = "unknown", motion = false, loading = false, icons = false, korean = false }) {
  const plan = { required: [], help: [], irrelevant: [], formUnknown: form === "unknown", table: null };
  const fb = form === true || (requestType === "redesign" && loading);
  const signal = form === true || motion;
  if (requestType === "partial" && !signal) return plan;
  if (step === "revise" && !goal) return plan;
  const key = step === "produce" ? `produce.${requestType === "partial" ? "partial" : surface}` : `revise.${requestType}`;
  const table = loaded.tables[key];
  if (!table) fail("external_selection_invalid", `선택표에 해당 표가 없습니다: ${key}`);
  plan.table = key;
  plan.required.push(...table.required);
  // 아이콘 원문은 아이콘이 있는 화면에만, 한국어 조판 원문은 한국어 화면에서 다른 도움 자료보다 앞에 둔다. 뺀 것은 이유와 함께 남긴다.
  const offered = table.help.filter(id => (id !== "FB" || fb) && (id !== "IU" || motion)), kept = [];
  for (const id of offered) {
    if (id === "IC" && !icons) { plan.irrelevant.push({ id, reason: "no_icon_signal" }); continue; }
    kept.push(id);
  }
  if (korean && kept.includes("CJ")) kept.unshift(...kept.splice(kept.indexOf("CJ"), 1));
  plan.help.push(...kept);
  if (form === true) plan.required.push(...loaded.forms.true);
  else if (form === "unknown" && requestType !== "partial") plan.required.push(...loaded.forms.unknown);
  if (motion) plan.required.push(...loaded.motion);
  plan.required = [...new Set(plan.required)];
  return plan;
}

/** 필수 목록을 우리 머리말과 함께 감싼 글자 수. */
export function requiredChars(loaded, ids) {
  return wrapParts(loaded, ids.map(id => unitText(loaded, id)), "").length;
}
const unitText = (loaded, id) => { const u = loaded.units[id]; return `[출처: ${u.source} @${u.commit} | ${u.license} | 발췌]\n${u.text}`; };
const wrapParts = (loaded, parts, runId) => {
  const inner = [loaded.priority, ...parts].join("\n\n");
  const id = sha256(`${runId}\n${inner}`).slice(0, 12);
  return `<전문 지침 id=${id}>\n${inner}\n</전문 지침>`;
};

/**
 * 발췌 블록. 필수가 상한을 넘으면 멈춘다. 우리 움직임 절 몫(reserve)과 수정 단계 최대 필수(worst)를 먼저 잡는다.
 * 도움 자료는 남는 자리에만 담고, 들어가지 않는 것은 이유와 함께 빼 둔다. 경계 표시는 실행마다 다르다.
 */
export function externalBlock(loaded, plan, { base, contextChars, targetChars, runId, reserve = 0, worst = [] }) {
  const wrap = parts => wrapParts(loaded, parts, runId);
  const room = contextChars - reserve;
  const required = plan.required;
  const requiredText = wrap(required.map(id => unitText(loaded, id)));
  const worstChars = worst.length ? requiredChars(loaded, worst) : 0;
  const need = Math.max(requiredText.length, worstChars);
  if (base + need > room) fail("external_required_over_limit", `필수 전문 지침이 입력 상한을 넘습니다(${base + need} / ${room}, 우리 움직임 절 ${reserve}자 제외). 필수: ${required.map(id => `${id}(${loaded.units[id].path})`).join(", ")}`);
  const used = [], dropped = [];
  let text = requiredText;
  for (const id of plan.help) {
    const next = wrap([...required, ...used, id].map(item => unitText(loaded, item)));
    if (next.length > targetChars) { dropped.push({ id, reason: "over_target" }); continue; }
    if (base + next.length > room) { dropped.push({ id, reason: "over_limit" }); continue; }
    used.push(id);
    text = next;
  }
  text = wrap([...required, ...used].map(item => unitText(loaded, item)));
  return { text, required, used, dropped, irrelevant: plan.irrelevant ?? [], chars: text.length, reserve, worst_chars: worstChars, delivered: [...required, ...used].map(id => ({ id, path: loaded.units[id].path, ranges: loaded.units[id].ranges, source_sha256: loaded.units[id].source_sha256, sha256: loaded.units[id].sha256, chars: loaded.units[id].text.length })) };
}
