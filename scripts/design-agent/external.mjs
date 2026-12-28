// 외부 전문 지침 원문 중 작업에 맞는 발췌만 골라 요청문에 넣는다. 기본은 꺼짐이고, 켜졌을 때만 원문을 읽는다.
// 원문은 데이터다. 안의 설치·스크립트·권한 명령은 실행하지 않는다. 우선 문단이 우리 규칙이 먼저라고 밝힌다.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BASE = "external-sources/design/";
const MANIFEST = `${BASE}manifest.json`;
const DEFAULT_TARGET = 30000;
const FORM_CODE = /<(form|input|select|textarea|dialog)\b|<(TextField|Checkbox|Radio|Select|Switch|Input|Form|Dialog|Modal)\w*\b|role=["'](dialog|textbox|combobox)["']/;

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

/** 폼 여부. 화면 설정이 정하면 그대로(설정 false인데 강한 신호가 있으면 충돌을 알린다). 설정이 없으면 화면 HTML의 신호만 본다. */
export function resolveForm({ setting, html = null }) {
  const strong = html !== null && FORM_CODE.test(html);
  if (setting === true) return { form: true, conflict: false };
  if (setting === false) return { form: false, conflict: strong };
  return { form: strong ? true : "unknown", conflict: false };
}

/** 원본·목록·선택표·우선 표를 읽고 확인한다. 하나라도 어긋나면 멈춘다. 호출 전에는 원문 파일을 읽지 않는다. */
export function loadExternal({ root = ROOT } = {}) {
  const readBytes = (rel, code, message) => { try { return fs.readFileSync(path.join(root, rel)); } catch { fail(code, message); } };
  const parse = (bytes, code, message) => { try { return JSON.parse(bytes.toString("utf8")); } catch { fail(code, message); } };
  const manifest = parse(readBytes(MANIFEST, "external_manifest_invalid", "외부 원문 목록을 읽지 못했습니다."), "external_manifest_invalid", "외부 원문 목록이 올바른 JSON이 아닙니다.");
  const sources = new Map(), hashes = new Map();
  for (const source of manifest.sources ?? []) {
    sources.set(source.source_id, { commit: source.source_revision, license: source.license });
    for (const file of source.files ?? []) hashes.set(file.path, file.sha256);
  }
  const ours = manifest.ours ?? [];
  const selectionPath = ours.find(item => item.role === "selection")?.path, priorityPath = ours.find(item => item.role === "priority")?.path;
  if (!selectionPath) fail("external_selection_invalid", "목록에 선택표 경로가 없습니다.");
  const selection = parse(readBytes(selectionPath, "external_selection_invalid", "선택표 파일이 없습니다."), "external_selection_invalid", "선택표가 올바른 JSON이 아닙니다.");
  if (selection.schema !== 1 || !selection.units || !selection.tables || !selection.revisions) fail("external_selection_invalid", "선택표 형식이 올바르지 않습니다.");
  const units = {};
  for (const [id, spec] of Object.entries(selection.units)) {
    const repoPath = BASE + spec.path, source = sources.get(spec.source_id);
    if (!source || !hashes.has(repoPath)) fail("external_manifest_invalid", `목록에 없는 원본: ${id}`);
    if (selection.revisions[spec.source_id] !== source.commit) fail("external_selection_invalid", `선택표의 고정 버전이 목록과 다릅니다: ${id}`);
    const bytes = readBytes(repoPath, "external_source_missing", `원본 파일이 없습니다: ${id} ${repoPath}`);
    if (sha256(bytes) !== hashes.get(repoPath)) fail("external_source_hash_mismatch", `원본 sha256이 목록과 다릅니다: ${id} ${repoPath}`);
    const lines = bytes.toString("utf8").split("\n");
    const ranges = spec.ranges ?? [[1, lines.length]];
    if (!Array.isArray(ranges) || ranges.some(([a, b]) => !(Number.isInteger(a) && Number.isInteger(b) && 1 <= a && a <= b && b <= lines.length))) fail("external_selection_invalid", `선택표 줄 범위가 원본과 맞지 않습니다: ${id}`);
    if (spec.first_line !== undefined && lines[ranges[0][0] - 1] !== spec.first_line) fail("external_selection_invalid", `선택표 첫 줄이 원본과 다릅니다: ${id}`);
    const text = ranges.map(([a, b]) => lines.slice(a - 1, b).join("\n")).join("\n");
    if (text.includes("</전문 지침")) fail("external_manifest_invalid", `원본에 경계 표시가 있습니다: ${id}`);
    units[id] = { id, source: spec.source_id, commit: source.commit, license: source.license, path: repoPath, ranges: ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(","), text, sha256: sha256(Buffer.from(text)) };
  }
  let priority = "";
  try { priority = fs.readFileSync(path.join(root, priorityPath ?? ""), "utf8").trim(); } catch { priority = ""; }
  if (priority === "") fail("external_priority_missing", "우선 문단 파일이 없거나 비어 있습니다.");
  return { units, priority, tables: selection.tables, forms: selection.forms, motion: selection.motion };
}

/** 작업별 발췌 선택. 수정은 개선 목표가 있을 때만, 부분 수정은 폼·움직임 신호가 있을 때만 준다. */
export function selectExternal(loaded, { step, requestType, surface = null, goal = false, form = "unknown", motion = false, loading = false }) {
  const plan = { required: [], help: [], formUnknown: form === "unknown", table: null };
  const fb = form === true || (requestType === "redesign" && loading);
  const signal = form === true || motion;
  if (requestType === "partial" && !signal) return plan;
  if (step === "revise" && !goal) return plan;
  const key = step === "produce" ? `produce.${requestType === "partial" ? "partial" : surface}` : `revise.${requestType}`;
  const table = loaded.tables[key];
  if (!table) return plan;
  plan.table = key;
  plan.required.push(...table.required);
  plan.help.push(...table.help.filter(id => (id !== "FB" || fb) && (id !== "IU" || motion)));
  if (form === true) plan.required.push(...loaded.forms.true);
  else if (form === "unknown" && requestType !== "partial") plan.required.push(...loaded.forms.unknown);
  if (motion) plan.required.push(...loaded.motion);
  plan.required = [...new Set(plan.required)];
  return plan;
}

/** 발췌 블록. 필수가 상한을 넘으면 멈춘다. 도움 자료는 순서대로 담고, 들어가지 않는 것만 건너뛴다. 경계 표시는 실행마다 다르다. */
export function externalBlock(loaded, plan, { base, contextChars, targetChars, runId }) {
  const unitText = id => { const u = loaded.units[id]; return `[출처: ${u.source} @${u.commit} | ${u.license} | ${u.path} L${u.ranges} | 발췌]\n${u.text}`; };
  const wrap = parts => {
    const inner = [loaded.priority, ...parts].join("\n\n");
    const id = sha256(`${runId}\n${inner}`).slice(0, 12);
    return `<전문 지침 id=${id}>\n${inner}\n</전문 지침>`;
  };
  const required = plan.required;
  const requiredText = wrap(required.map(unitText));
  if (base + requiredText.length > contextChars) fail("external_required_over_limit", `필수 전문 지침이 입력 상한을 넘습니다(${base + requiredText.length} / ${contextChars}). 필수: ${required.join(", ")}`);
  const used = [], dropped = [];
  let text = requiredText;
  for (const id of plan.help) {
    const next = wrap([...required, ...used, id].map(item => unitText(item)));
    if (next.length > targetChars || base + next.length > contextChars) { dropped.push({ id, reason: "over_target" }); continue; }
    used.push(id);
    text = next;
  }
  text = wrap([...required, ...used].map(item => unitText(item)));
  if (base + text.length > contextChars) fail("external_required_over_limit", "전문 지침이 입력 상한을 넘습니다.");
  return { text, required, used, dropped, chars: text.length, delivered: [...required, ...used].map(id => ({ id, path: loaded.units[id].path, ranges: loaded.units[id].ranges, sha256: loaded.units[id].sha256, chars: loaded.units[id].text.length })) };
}
