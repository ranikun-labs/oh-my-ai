// 디자인 전용: 측정할 화면 목록과 필수 검사. 범용 후보: 고정 SHA에서 도구를 꺼내 실행하고 종료 코드와 내용을 함께 대조.
import fs from "node:fs";
import path from "node:path";
import { SCREEN_PROBE, askedMeanings, mustShowWhole } from "./content.mjs";
import { BlockedError, git, sha256 } from "./context.mjs";
import { runProcess } from "./process.mjs";

const TOOL_PATH = "scripts/measure-screen.mjs";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// 도구가 적은 level과 상관없이 여기 적힌 검사는 모든 화면에 반드시 있어야 한다.
export const REQUIRED_CHECKS = ["page-overflow", "text-clipped", "js-error", "state-rendered", "product-name", "mockup-label", "sample-data-label"];
const EXCEPTION_CHECK = "text-clipped";

// 나쁜 값을 넣은 화면은 같은 상태라도 따로 본다.
const stateOf = image => image.hash.match(/^state=([^&]*)/)[1] + ({ long: "(긴 값)", empty: "(빈 값)" }[image.hash.match(/&data=(\w+)/)?.[1]] ?? "");
/** 수정 AI에게 줄 그림. 결함이 있는 상태마다 한 장을 먼저 넣고 남는 자리를 화면 순서대로 채운다. 고칠 수 있는 결함의 상태가 먼저다. */
export function pickDefectImages(images, defects, max) {
  // 결함이 가리킨 화면. 상태만 적힌 결함은 그 상태의 첫 화면을 쓴다.
  const filesOf = defect => {
    const named = images.filter(image => image.file === `${defect.view}.png` || defect.evidence?.includes(image.file));
    return [...named, ...(defect.states ?? []).filter(state => !named.some(image => stateOf(image) === state)).flatMap(state => images.find(image => stateOf(image) === state) ?? [])];
  };
  const inOrder = [...defects.filter(defect => defect.fixable !== false), ...defects.filter(defect => defect.fixable === false)].flatMap(filesOf);
  const wanted = images.filter(image => inOrder.includes(image)), urgent = new Set(defects.filter(defect => defect.fixable !== false).flatMap(filesOf).map(stateOf));
  const states = [...new Set(wanted.map(stateOf))].sort((a, b) => urgent.has(b) - urgent.has(a));
  const first = states.slice(0, max).map(state => inOrder.find(image => stateOf(image) === state)), rest = wanted.filter(image => !first.includes(image)).slice(0, max - first.length);
  return { images: images.filter(image => first.includes(image) || rest.includes(image)), withoutImage: states.slice(max) };
}

export function buildViews({ product, screen, colors, required = [], contractItems = [], content, data }) {
  const [mainMode, ...otherModes] = product.modes;
  const [mainState, ...otherStates] = screen.states;
  const asked = content ? askedMeanings(content) : [];
  const expected = state => {
    const items = required.filter(item => item.state === state).map(({ id, kind, text, href, role }) => ({ id, kind, text, ...(href !== undefined ? { href } : {}), ...(role !== undefined ? { role } : {}) }));
    // 나쁜 값을 넣은 화면은 평소 화면의 글과 비교하므로 첫 화면의 글도 받는다.
    return items.length === 0 && (asked.some(item => item.states.includes(state)) || (state === mainState && data?.cases.length > 0)) ? [SCREEN_PROBE] : items;
  };
  // 링크·제목 계약은 원문 찍기(expectTexts)와 별개로, 문구 분류와 상관없이 모든 필수 항목에서 본다.
  const contract = state => contractItems.filter(item => item.state === state).map(({ id, text, href, role }) => ({ id, text, ...(href !== undefined ? { href } : {}), ...(role !== undefined ? { role } : {}) }));
  const view = (id, width, textScale, state, mode) => ({
    id, width, height: width < 768 ? 812 : 900, textScale, hash: `state=${state}&mode=${mode}`,
    expectAttrs: { "data-state": state, "data-mode": mode }, allowedColors: [...new Set(Object.values(colors[mode]))],
    ...(expected(state).length > 0 ? { expectTexts: expected(state) } : {}),
    ...(contract(state).length > 0 ? { contractTexts: contract(state) } : {}),
  });
  const dataView = (name, width, textScale) => {
    const id = textScale === 1 ? `m${width}-data-${name}` : `m${width}-data-${name}-text${textScale}`;
    const base = view(id, width, textScale, mainState, mainMode), fields = data.fields.filter(item => name === "long" || item.optional);
    return { ...base, hash: `${base.hash}&data=${name}`, expectAttrs: { ...base.expectAttrs, "data-values": name }, data: { case: name, fields: fields.map(({ field, kind }) => ({ field, kind })) },
      expectTexts: name === "long" ? fields.map(item => ({ id: dataId(item.field), kind: "text", text: item.long })) : [SCREEN_PROBE] };
  };
  return [
    view("m375", 375, 1, mainState, mainMode), view("d1440", 1440, 1, mainState, mainMode),
    view("m375-text2", 375, 2, mainState, mainMode), view("d1440-text2", 1440, 2, mainState, mainMode),
    ...otherModes.map(mode => view(`m375-mode-${mode}`, 375, 1, mainState, mode)),
    ...otherStates.map(state => view(`m375-state-${state}`, 375, 1, state, mainMode)),
    // 나쁜 값 화면은 가장 좁은 폭(320)과 글자 두 배에서도 잰다. 나쁜 값 화면마다 그 조합 하나만 더한다.
    ...(data?.cases ?? []).map(name => dataView(name, 320, 2)),
    ...(data?.cases ?? []).map(name => dataView(name, 375, 1)),
  ];
}

export const buildMeasureConfig = ({ file, views, product }) => ({
  schema: 1, file, views,
  name: { expected: product.name.expected, forbidden: product.name.forbidden ?? [] },
  requireLabels: { mockup: true, sampleData: true },
});

/** 도구가 작업 중인 파일이 아니라 고정 SHA의 내용으로 돌게 scripts/만 꺼낸다. */
export function extractMeasureTool({ repo, sha, dir }) {
  let rows;
  try { rows = git(repo, ["ls-tree", "-r", "-z", sha, "--", "scripts"]).split("\0").filter(Boolean); } catch { rows = []; }
  const files = rows.map(row => row.match(/^100(?:644|755) blob [0-9a-f]+\t([\s\S]+)$/)?.[1]).filter(Boolean);
  if (!files.includes(TOOL_PATH)) throw new BlockedError("measure_tool_missing", "design-system의 고정 버전에 화면 측정 도구가 없습니다.");
  for (const file of files) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, git(repo, ["cat-file", "blob", `${sha}:${file}`], { encoding: "buffer" }));
  }
  const script = path.join(dir, TOOL_PATH);
  return { script, sha, sha256: sha256(fs.readFileSync(script)) };
}

export async function runMeasure({ script, configPath, outDir, timeoutMs }) {
  const run = await runProcess(process.execPath, [script, "--config", configPath, "--out", outDir], { cwd: path.dirname(outDir), timeoutMs });
  return { exitCode: run.exitCode, timedOut: run.timedOut, spawnError: run.spawnError, stderr: run.stderr.slice(0, 500), ms: run.ms };
}

export function readRegular(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error("not a regular file");
  return fs.readFileSync(file);
}

/** result.json이 이번 도구·이번 HTML·이번 설정·이번 이미지에서 나온 것인지 다시 계산해 확인한다. */
export function readMeasurement({ dir, configPath, htmlSha256, toolSha256 }) {
  const problems = [];
  let result, config = null;
  try {
    const configBytes = readRegular(configPath);
    config = JSON.parse(configBytes);
    result = JSON.parse(readRegular(path.join(dir, "result.json")));
    if (result?.schema !== 1 || result.tool !== "measure-screen" || !Array.isArray(result.views)) return { problems: ["result_format"], result: null, config };
    if (result.configSha256 !== sha256(configBytes)) problems.push("config_hash_mismatch");
  } catch { return { problems: ["result_missing"], result: null, config }; }
  if (!htmlSha256 || result.inputSha256 !== htmlSha256) problems.push("input_hash_mismatch");
  if (!toolSha256 || result.toolSha256 !== toolSha256) problems.push("tool_hash_mismatch");
  if (!Array.isArray(result.blockedRequests)) problems.push("blocked_requests_missing");
  if (new Set(result.views.map(view => view?.id)).size !== result.views.length) problems.push("view_duplicated");
  for (const wanted of config.views) {
    const view = result.views.find(item => item?.id === wanted.id);
    if (!view) { problems.push(`view_missing:${wanted.id}`); continue; }
    if (view.width !== wanted.width || (view.textScale ?? 1) !== wanted.textScale) problems.push(`view_mismatch:${wanted.id}`);
    if (!(view.measured?.elements > 0)) problems.push(`nothing_measured:${wanted.id}`);
    try {
      if (typeof view.screenshot !== "string" || path.basename(view.screenshot) !== view.screenshot) throw new Error("path");
      const image = readRegular(path.join(dir, view.screenshot));
      if (!image.subarray(0, 8).equals(PNG) || sha256(image) !== view.screenshotSha256) throw new Error("hash");
    } catch { problems.push(`screenshot_invalid:${wanted.id}`); }
  }
  return { problems, result, config };
}

const clip = (value, max) => (typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value)).slice(0, max);

/** 상태 속성만 바꾸고 화면은 그대로인 시안을 잡는다. 측정 도구는 이 경우를 알지 못한다. */
function identicalStates(result, config) {
  const first = new Map(), defects = [];
  for (const wanted of config.views) {
    const shot = result.views.find(view => view.id === wanted.id)?.screenshotSha256;
    const state = wanted.expectAttrs?.["data-state"];
    const key = [wanted.width, wanted.textScale, wanted.expectAttrs?.["data-mode"], shot].join("|");
    const other = first.get(key);
    if (!other) first.set(key, { id: wanted.id, state });
    else if (other.state !== state) {
      defects.push({ check: "states-identical", view: wanted.id, selector: `state:${state}`, text: "", detail: `${other.id}(${other.state}) 화면과 완전히 같음. 상태가 실제로 그려지지 않음` });
    }
  }
  return defects;
}

const dataId = field => `data:${field}`;
const shows = (text, word) => new RegExp(`(?<![A-Za-z0-9_])${word.replace(/[[\]]/g, "\\$&")}(?![A-Za-z0-9_])`).test(text ?? "");
const bare = value => String(value ?? "").replace(/\s+/g, "");
/**
 * 긴 값·빈 값을 넣은 화면을 본다. 넘침과 잘림은 측정 도구가 다른 화면과 똑같이 판정하고, 여기서는 값이 실제로 들어갔는지와 뜻이 바뀌게 줄었는지만 본다.
 * 이름이나 문구를 말줄임으로 줄인 것은 알림이다.
 */
function judgeData(result, config) {
  const usual = result.views.find(view => view.id === config.views[0].id), defects = [], notices = [], notRun = [], shot = id => result.views.find(view => view.id === id)?.screenshotSha256;
  for (const wanted of config.views.filter(view => view.data)) {
    const view = result.views.find(item => item.id === wanted.id), check = view?.checks?.find(item => item.id === "expected-text");
    if (!["PASS", "FAIL"].includes(check?.status) || typeof view.visibleText !== "string") { notRun.push(`${wanted.id}:expected-text:${check?.status ?? "missing"}`); continue; }
    const add = (id, selector, detail) => defects.push({ check: id, view: wanted.id, selector, text: "", detail });
    // 320 화면은 평소(375) 그림과 비교할 수 없다. 같은 값의 375 화면이 칸 없음이면 이 화면도 그 판정을 따르고, 따로 결함을 만들지 않는다.
    if (wanted.width !== 375 && shot(`m375-data-${wanted.data.case}`) === shot(usual.id)) continue;
    if (shot(wanted.id) === shot(usual.id)) {
      // data 값을 받았다고 표시했는데 그대로면 이 상태에 칸이 없는 것일 수 있다. 결함으로 고치게 하지 않고 확인하지 못했다고 남긴다.
      const received = view.checks.find(item => item.id === "state-rendered")?.status === "PASS";
      if (received) defects.push({ check: "data-no-slot", view: wanted.id, selector: wanted.data.case, text: "", detail: "평소 화면과 같음. 이 상태에 칸이 없거나 값이 들어가지 않아 확인 안 함", status: "UNKNOWN", fixable: false });
      else add("data-not-rendered", wanted.data.case, "평소 화면과 완전히 같음. 값이 실제로 들어가지 않음");
      continue;
    }
    // 평소 화면에도 있는 낱말은 빈 값이 드러난 것이 아니라 원래 문구다.
    const broken = ["undefined", "null", "NaN", "[object Object]"].find(word => shows(view.visibleText, word) && !shows(usual.visibleText, word));
    if (broken) add("data-placeholder-shown", wanted.data.case, `값 대신 ${broken}이 보임`);
    if (wanted.data.case !== "long") continue;
    const cut = (view.checks.find(item => item.id === "text-ellipsis")?.findings ?? []).map(item => bare(item?.text).replace(/(?:…|\.{3})$/, "").slice(0, 12)).filter(text => text.length >= 2);
    for (const { id } of check.findings ?? []) {
      const item = wanted.data.fields.find(row => dataId(row.field) === id), value = bare(wanted.expectTexts.find(row => row.id === id)?.text);
      if (!item) continue;
      if (mustShowWhole(item.kind)) add("data-value-lost", id, "숫자·금액·날짜가 그대로 보이지 않음. 줄이거나 가리면 뜻이 바뀜");
      else if (cut.some(text => value.startsWith(text) || text.startsWith(value))) notices.push({ check: "data-value-shortened", view: wanted.id, status: "FAIL", reason: "", count: 1, findings: [{ check: "data-value-shortened", view: wanted.id, selector: id, text: "", detail: "긴 값을 말줄임으로 줄임. 전체를 볼 길이 있는지 확인" }] });
      else add("data-value-missing", id, "긴 값이 화면에 다 보이지 않음");
    }
  }
  return { defects, notices, notRun };
}

/** 시안은 파일 하나로 완성돼야 한다. 도구가 막은 외부 요청이 있으면 불합격이다. */
const externalRequests = result => result.blockedRequests.map(item => ({
  check: "external-request", view: clip(item?.view, 80), selector: clip(item?.url ?? item, 300), text: "", detail: "index.html 밖의 파일이나 주소를 요청함",
}));

/**
 * 필수 문구·조작 중 화면에서 찾지 못한 것을 id별로 묶는다. 왜 없는지는 여기서 판단하지 않는다.
 * 설정이 요구했는데 도구가 이 검사를 하지 않았으면(옛 버전 등) 통과가 아니라 notRun이다.
 */
/** 화면 제목·링크 목적지 계약. 측정하지 못한 것은 확인 안 함(limits)으로 남기고, 원문과 다른 것만 결함으로 적는다. */
const squeeze = value => String(value).replace(/\s+/g, " ").trim();
const compact = value => String(value).replace(/\s+/g, "");
// 이름 비교: 앞뒤 기호·공백을 뺀다(기존 문구 검사와 같은 정규화). {{이름}} 자리표시는 아무 글자나 맞는다.
// 앞뒤 기호를 빼되 {{이름}} 자리표시의 중괄호는 남긴다. 기호만 있는 이름("×")은 빈 값이 아니라 원문으로 비교한다.
const nameOf = value => {
  // {{이름}} 자리표시 안의 중괄호는 건드리지 않고, 자리표시 바깥의 앞뒤 기호만 뺀다.
  const parts = squeeze(value).split(/(\{\{[^{}]*\}\})/);
  parts[0] = parts[0].replace(/^[\s\p{P}\p{S}]+/u, "");
  parts[parts.length - 1] = parts[parts.length - 1].replace(/[\s\p{P}\p{S}]+$/u, "");
  return parts.join("");
};
const labelOf = value => nameOf(value) || squeeze(value);
const sameText = (actual, wanted) => {
  if (!/\{\{[^{}]*\}\}/.test(wanted)) return compact(actual) === compact(wanted);
  const pattern = wanted.split(/\{\{[^{}]*\}\}/).map(part => compact(part).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s\\S]*");
  return new RegExp(`^${pattern}$`, "u").test(compact(actual));
};
/** 목적지 비교. 끝 슬래시는 경로가 루트가 아닐 때 한 개만 뺀다. 빈 주소, #, ?는 그대로 비교한다. */
export const normalizeHref = value => {
  const text = String(value).trim();
  const at = text.search(/[?#]/), path = at === -1 ? text : text.slice(0, at), rest = at === -1 ? "" : text.slice(at);
  return (path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path) + rest;
};
/** 말줄임 여부는 글자가 아니라 도구의 text-ellipsis 결과로 안다. 보인 제목이 전체 글의 앞부분이면 잘린 것이다. */
const titleCut = (view, shown) => (view.checks ?? []).some(check => check.id === "text-ellipsis"
  && (Array.isArray(check.findings) ? check.findings : []).some(row => /(^|\s|>)h1$/.test(row?.selector ?? "") || (compact(row?.text ?? "").startsWith(compact(shown)) && compact(row?.text ?? "").length > compact(shown).length)));
const actualHref = row => (typeof row.href === "string" ? normalizeHref(row.href) : null);
/** 같은 상태·같은 이름의 필수 링크 묶음을 함께 판정한다. 목적지가 빠지면 결함, 목록에 적지 않은 같은 이름 링크가 있으면 한계, 모두 맞으면 통과. */
function linkGroupChecks(view, key, group, defects, notRun) {
  const ids = group.map(item => item.id).join(",");
  const rows = view.visibleLinks.filter(row => row && sameText(labelOf(row.name ?? ""), key));
  // 이름이 목록에 없으면 없다고 단정하지 않는다(카드 전체 링크, 스크립트 이동 등을 못 볼 수 있다).
  if (rows.length === 0) { notRun.push(`link-not-listed:${ids}`); return; }
  if (rows.some(row => /…$/.test(row.name ?? ""))) { notRun.push(`link-name-cut:${ids}`); return; }
  const listed = group.map(item => normalizeHref(item.href));
  const missing = group.filter(item => !rows.some(row => actualHref(row) === normalizeHref(item.href)));
  if (missing.length > 0) {
    const shown = rows.map(row => row.href ?? "주소 없음").join(", ");
    const detail = group.length === 1 && rows.length === 1
      ? `필수 링크 목적지가 다름. 기대 ${group[0].href}, 실제 ${rows[0].href ?? "주소 없음"}`
      : `필수 링크 목적지가 없음. 기대 ${missing.map(item => item.href).join(", ")}, 이 이름의 실제 링크 ${shown}`;
    defects.push({ check: "contract-link", view: view.id, selector: `"${group[0].text}"`, text: shown, detail });
    return;
  }
  // 같은 이름 링크가 목적지만 바꿔 서로 자리를 바꾼 것과 순서만 바뀐 재배치는 이름·주소만으로 구분되지 않는다. 결함으로 단정하지 않고 확인 필요로 남긴다.
  const extras = rows.filter(row => !listed.includes(actualHref(row)));
  // 위·아래 메뉴처럼 목록 전체가 반복되거나(/1,/2,/1,/2) 연속 중복(/1,/1,/2)인 정상 화면은 자리 바꿈으로 보지 않는다.
  const seq = rows.map(actualHref), collapsed = seq.filter((href, index) => href !== seq[index - 1]);
  const repeated = seq.length % listed.length === 0 && seq.every((href, index) => href === listed[index % listed.length]);
  if (extras.length === 0 && new Set(listed).size > 1 && !repeated && collapsed.join("|") !== listed.join("|") && seq.join("|") !== listed.join("|")) {
    notRun.push(`link-ambiguous:${ids}: 같은 이름의 링크라 어느 쪽인지 확인 필요 "${key}" (기대 순서 ${listed.join(", ")}, 실제 순서 ${seq.join(", ")})`);
    return;
  }
  for (const row of rows) {
    if (listed.includes(actualHref(row))) continue;
    notRun.push(`link-extra:${ids}: 같은 이름의 적지 않은 링크 있음 "${key}" → ${row.href ?? "주소 없음"}`);
  }
}
export function contractChecks(view, items, state) {
  const defects = [], notRun = [];
  const links = items.filter(item => item.href !== undefined);
  if (links.length > 0 && !Array.isArray(view.visibleLinks)) for (const item of links) notRun.push(`link-unmeasured:${item.id}`);
  else if (links.length > 0 && view.visibleLinksTruncated) for (const item of links) notRun.push(`link-truncated:${item.id}`);
  else if (links.length > 0) {
    const groups = new Map();
    for (const item of links) {
      const key = labelOf(item.text);
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    for (const [key, group] of groups) linkGroupChecks(view, key, group, defects, notRun);
  }
  for (const item of items.filter(item => item.role === "title")) {
    if (view.visibleTitle === undefined) { notRun.push(`title-unmeasured:${item.id}`); continue; }
    if (Array.isArray(view.visibleTitles)) { notRun.push(`title-multiple:${item.id}`); continue; }
    if (view.visibleTitle === null) { notRun.push(`title-missing:${item.id}`); continue; }
    if (titleCut(view, view.visibleTitle)) { notRun.push(`title-cut:${item.id}`); continue; }
    if (!sameText(view.visibleTitle, item.text)) defects.push({ check: "contract-title", view: view.id, selector: `h1 (${state})`, text: view.visibleTitle, detail: `상태 ${state}의 제목이 원문과 다름. 기대 "${item.text}", 실제 "${view.visibleTitle}"` });
  }
  return { defects, notRun };
}

export function judgeRequired({ result, config }) {
  const missing = new Map(), screens = {}, notRun = [], defects = [], limits = [];
  let expected = 0;
  for (const wanted of config.views.filter(view => view.expectTexts?.length > 0 && !view.data)) {
    expected += wanted.expectTexts.filter(item => item.id !== SCREEN_PROBE.id).length;
    const view = result.views.find(item => item.id === wanted.id);
    const check = view?.checks?.find(item => item.id === "expected-text");
    const findings = Array.isArray(check?.findings) ? check.findings : [];
    const known = findings.every(item => wanted.expectTexts.some(text => text.id === item?.id));
    if (!["PASS", "FAIL"].includes(check?.status)) notRun.push(`${wanted.id}:expected-text:${check?.status ?? "missing"}`);
    else if (!known || check.truncated || (check.status === "FAIL") !== (findings.length > 0)) notRun.push(`${wanted.id}:expected-text:contradiction`);
    else if (typeof view.visibleText !== "string") notRun.push(`${wanted.id}:expected-text:visible_text_missing`);
    else {
      screens[wanted.id] = {
        state: wanted.expectAttrs["data-state"], text: view.visibleText, textCut: Boolean(view.visibleTextTruncated),
        // 실제로 보이는 조작의 이름. 도구가 주지 않았거나 잘렸으면 없는 이름을 확인할 수 없다.
        actions: Array.isArray(view.visibleActions) ? view.visibleActions.filter(name => typeof name === "string") : [],
      };
      for (const id of new Set(findings.map(item => item.id).filter(item => item !== SCREEN_PROBE.id))) {
        const { kind, text } = wanted.expectTexts.find(item => item.id === id);
        const item = missing.get(id) ?? { id, kind, text, states: [], views: [], details: {} };
        const state = wanted.expectAttrs["data-state"];
        if (!item.states.includes(state)) item.states.push(state);
        item.views.push(wanted.id);
        item.details[wanted.id] = clip(findings.find(row => row.id === id).detail, 200);
        missing.set(id, item);
      }
    }
  }
  // 화면 이름·상태 문구처럼 원문이 찍히지 않는 필수 항목도 링크·제목은 확인한다. 못 잰 것은 한계로 남기고 완료를 막지 않는다.
  for (const wanted of config.views.filter(view => view.contractTexts?.length > 0 && !view.data)) {
    const view = result.views.find(item => item.id === wanted.id);
    if (!view) { limits.push(`${wanted.id}:view-missing: 화면을 재지 못해 필수 링크·제목을 확인하지 못함`); continue; }
    const contract = contractChecks(view, wanted.contractTexts, wanted.expectAttrs["data-state"]);
    defects.push(...contract.defects);
    limits.push(...contract.notRun.map(row => `${wanted.id}:${row}`));
  }
  return { expected, missing: [...missing.values()], screens, notRun, defects, limits };
}

/** 평가 AI가 화면마다 반드시 답하는 측정 알림. 로고·비활성 글자 같은 오탐이 있어 코드가 바로 불합격으로 올리지는 않는다. */
export const ANSWER_REQUIRED = ["contrast", "off-theme-color"];
/** 도구가 다 재지 못한 필수 알림. 평가 AI가 괜찮다고 해도 잰 것으로 바뀌지 않는다. */
export const unmeasured = notices => notices.filter(item => ANSWER_REQUIRED.includes(item.check) && item.reason).map(({ check, view, reason }) => ({ check, view, reason }));

/** 검사별 결과를 결함·알림으로 바꾼다. 필수 검사가 없거나 실행되지 않았으면 notRun에 남는다. */
export function judgeMeasurement({ result, config, exitCode }) {
  const defects = [], notices = [], notRun = [];
  let anyNotRun = false;
  for (const view of result.views) {
    // 필수 문구를 요구한 화면의 expected-text는 judgeRequired가 따로 다룬다.
    const separate = config.views.some(item => item.id === view.id && item.expectTexts?.length > 0);
    const checks = Array.isArray(view.checks) ? view.checks : [];
    for (const id of REQUIRED_CHECKS) if (!checks.some(check => check.id === id)) notRun.push(`${view.id}:${id}:missing`);
    for (const check of checks) {
      const required = REQUIRED_CHECKS.includes(check.id) || check.level === "fail";
      const findings = Array.isArray(check.findings) ? check.findings : [];
      const at = `${view.id}:${check.id}`;
      if (!["PASS", "FAIL", "NOT_RUN", "SKIPPED"].includes(check.status)) { notRun.push(`${at}:status_unknown`); continue; }
      if (check.status === "NOT_RUN") anyNotRun = true;
      if (separate && check.id === "expected-text") continue;
      if (required && ["NOT_RUN", "SKIPPED"].includes(check.status)) { notRun.push(`${at}:${check.status}`); continue; }
      if (required && check.status === "PASS" && findings.length > 0) { notRun.push(`${at}:contradiction`); continue; }
      const rows = findings.map(item => ({ check: check.id, view: view.id, selector: clip(item?.selector, 300), text: clip(item?.text, 40), detail: clip(item?.detail, 200) }));
      const total = Number.isSafeInteger(check.total) ? check.total : rows.length;
      if (required) {
        if (check.status !== "FAIL") continue;
        defects.push(...(rows.length > 0 ? rows : [{ check: check.id, view: view.id, selector: "", text: "", detail: clip(check.reason, 200) }]));
        if (check.truncated) defects.push({ check: check.id, view: view.id, selector: "(목록 밖)", text: "", detail: `도구가 목록에서 줄인 결함이 더 있음, 전체 ${total}건` });
      } else if (rows.length > 0 || check.status === "NOT_RUN" || (ANSWER_REQUIRED.includes(check.id) && check.status === "PASS" && check.reason)) {
        // 도구는 그라데이션·이미지 위 글자를 재지 못해도 PASS로 적고 이유만 남긴다. 통과로 읽히지 않게 알림으로 넘긴다.
        notices.push({ check: check.id, view: view.id, status: check.status, reason: clip(check.reason, 200), count: total, findings: rows.slice(0, 5) });
      }
    }
  }
  // 종료 코드·요약과 내용이 서로 다르면 어느 쪽도 믿지 않는다.
  const expected = anyNotRun ? 2 : defects.length > 0 ? 1 : 0;
  if (exitCode !== expected) notRun.push(`exit_code_mismatch:${exitCode}_expected_${expected}`);
  if ((result.summary?.fail > 0) !== (defects.length > 0)) notRun.push("summary_mismatch");
  const data = judgeData(result, config);
  defects.push(...identicalStates(result, config), ...externalRequests(result), ...data.defects);
  notices.push(...data.notices);
  notRun.push(...data.notRun);
  for (const defect of defects) defect.key = `${defect.check}|${defect.selector}`;
  const required = judgeRequired({ result, config });
  notRun.push(...required.notRun);
  defects.push(...required.defects);
  for (const defect of required.defects) defect.key = `${defect.check}|${defect.selector}`;
  return { defects, notices, notRun, required, limits: required.limits };
}

/** 제작 AI의 예외 제안 중 실제 잘림 결함과 정확히 맞는 것만 평가 대상이 된다. 결함에 exceptionId를 붙인다. */
export function matchExceptions(proposals, defects) {
  const matched = [], ignored = [];
  for (const [index, item] of (Array.isArray(proposals) ? proposals : []).slice(0, 50).entries()) {
    const why = typeof item?.reason === "string" ? item.reason.trim().slice(0, 300) : "";
    const target = item?.check === EXCEPTION_CHECK && defects.find(defect => defect.check === EXCEPTION_CHECK && !defect.exceptionId
      && defect.view === item.view && defect.selector === item.selector && !["", "(목록 밖)"].includes(defect.selector));
    if (!target || !why) {
      ignored.push({ index, reason: item?.check !== EXCEPTION_CHECK ? "check_not_allowed" : target ? "reason_missing" : "no_matching_defect" });
      continue;
    }
    target.exceptionId = `E${matched.length + 1}`;
    matched.push({ id: target.exceptionId, check: target.check, view: target.view, selector: target.selector, text: target.text, reason: why });
  }
  return { matched, ignored };
}

export const defectsDigest = defects => sha256(JSON.stringify(defects.map(({ check, view, selector }) => [check, view, selector])));

const PROBE_HTML = '<!doctype html><html lang="ko" data-state="probe" data-mode="light"><head><meta charset="utf-8"><title>점검</title></head><body><p>시안 — 제품 반영 승인 아님, 가상 데이터</p></body></html>';

/** 돈을 쓰기 전에 브라우저까지 실제로 돌아가는지 간단한 화면 한 장으로 확인한다. */
export async function probeMeasure({ measure, tool, dir, timeoutMs }) {
  const file = path.join(dir, "probe.html"), configPath = path.join(dir, "probe.config.json"), outDir = path.join(dir, "probe");
  fs.writeFileSync(file, PROBE_HTML);
  fs.mkdirSync(outDir);
  fs.writeFileSync(configPath, JSON.stringify({
    schema: 1, file, name: { expected: [], forbidden: [] }, requireLabels: { mockup: true, sampleData: true },
    views: [{ id: "probe", width: 375, height: 812, textScale: 1, hash: "", expectAttrs: { "data-state": "probe" }, allowedColors: [] }],
  }));
  const run = await measure({ script: tool.script, configPath, outDir, timeoutMs });
  const { problems } = readMeasurement({ dir: outDir, configPath, htmlSha256: sha256(PROBE_HTML), toolSha256: tool.sha256 });
  if (problems.length > 0) throw new BlockedError("measure_tool_unusable", `화면 측정 도구가 이 환경에서 돌지 않습니다: ${problems.join(", ")} ${run.stderr ?? ""}`.trim());
}
