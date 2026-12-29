// 범용 후보: 실행 기록 저장, 결과 파일 봉인, 다시 확인. 디자인 전용: 측정 결과 대조.
// 같은 사용자가 고칠 수 있는 로컬 기록이다. 보안 증명이 아니라 절차 확인용이다.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publishUserLocalStateAtomically, resolveUserLocalStateLocation } from "../lib/user-local-state.mjs";
import { COPY_KIND, INTRO_KIND, VOICE_KIND, collectGapAnswers, contextCleared, copyNeed, sha256 } from "./context.mjs";
import { defectsDigest, judgeMeasurement, readMeasurement, readRegular } from "./measure.mjs";
import { claimsRecordValid } from "./claims.mjs";
import { answerDefects, collectAnswers, deliverableDefects, requestDefects } from "./deliverables.mjs";
import { copyDefects, copyIds, copyRecord, judgeCopy } from "./copy.mjs";
import { GATES, shownOn, judgeCompared, judgeFixes, judgeMeanings, judgeMissing, ruleConflicts } from "./prompts.mjs";
import { PLAN_FILE, answerRecord, judgePlan, judgeQuality, planDefects, qualityDefects, readPlan } from "./plan.mjs";
import { STOPPED_NOTE, WORKFLOW, chooseVersion, comparable, decideResult, keptNote, onlyVisualLeft } from "./workflow.mjs";
import { realRuntime } from "./adapters/runtimes.mjs";

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

export function createRunRecord({ stateRoot, protectedRepos = [], now = new Date() }) {
  const id = `${now.toISOString().replace(/[-:]/g, "").replace(/\..*/, "Z")}-${crypto.randomBytes(4).toString("hex")}`;
  const options = { stateRootOverride: stateRoot, protectedRepositoryCwds: protectedRepos };
  const location = resolveUserLocalStateLocation(REPO_ROOT, `design-agent/runs/${id}/run.json`, options);
  const sealLocation = resolveUserLocalStateLocation(REPO_ROOT, `design-agent/seals/${id}.json`, options);
  const run = {
    schema: 1, run_id: id, workflow: { ...WORKFLOW }, started_at: now.toISOString(), finished_at: null,
    steps: [], ai_calls: [], files: [], result: null, product_applied: false,
  };
  const save = () => publishUserLocalStateAtomically(location, `${JSON.stringify(run, null, 2)}\n`);
  save();
  const dir = location.directoryPath;
  const track = relative => {
    const bytes = readRegular(path.join(dir, relative));
    const entry = { path: relative, sha256: sha256(bytes), bytes: bytes.length };
    if (!run.files.some(file => file.path === relative)) run.files.push(entry);
    return entry;
  };
  return {
    id, dir, run, save, track,
    path: relative => path.join(dir, relative),
    write(relative, contents) {
      const file = path.join(dir, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, contents, { mode: 0o600, flag: "wx" });
      return track(relative);
    },
    /** 기록 자체의 해시를 실행 폴더 밖에 따로 둔다. */
    seal() {
      run.finished_at = new Date().toISOString();
      save();
      publishUserLocalStateAtomically(sealLocation, `${JSON.stringify({ schema: 1, run_id: id, run_sha256: sha256(fs.readFileSync(location.filePath)) })}\n`);
    },
  };
}

function listFiles(dir, base = "") {
  return fs.readdirSync(path.join(dir, base), { withFileTypes: true }).flatMap(entry => {
    const relative = path.posix.join(base, entry.name);
    return entry.isDirectory() ? listFiles(dir, relative) : [relative];
  });
}

/** 필수 항목을 요구한 실행이면 빠진 항목의 판정을 다시 계산해 기록·결함과 같은지 본다. 요구하지 않은 이전 형식의 기록은 그대로 둔다. */
function checkRequired(dir, run, version, required) {
  const step = run.steps.find(item => item.id === "evaluate" && item.version === version && ["PASS", "FAIL"].includes(item.status));
  if (required.expected === 0 || !step) return [];
  try {
    const output = JSON.parse(readRegular(path.join(dir, `evaluation/v${version}.json`)));
    const { judged, defects } = judgeMissing(output.missing, {
      ...required, classes: Object.fromEntries((run.content_contract?.items ?? []).map(item => [item.id, item.class])), meant: (run.content_contract?.states ?? []).map(item => item.state), inRequest: item => step.required_judgement?.find(row => row.id === item.id)?.verified === true,
    });
    const same = JSON.stringify(judged.map(item => [item.id, item.verdict, item.verified])) === JSON.stringify(step.required_judgement?.map(item => [item.id, item.verdict, item.verified]));
    const open = version !== run.final_version || defects.every(defect => run.open_defects.some(item => item.key === defect.key));
    return same && open && !(defects.length > 0 && step.status === "PASS") ? [] : [`required_v${version}:judgement_changed`];
  } catch { return [`required_v${version}:judgement_unreadable`]; }
}

/** 뜻을 물은 실행이면 저장된 답과 측정한 글로 판정을 다시 계산한다. 계약을 기록하지 않던 이전 실행은 그대로 둔다. */
function checkContent(dir, run, version, { screens }) {
  const step = run.steps.find(item => item.id === "evaluate" && item.version === version && ["PASS", "FAIL"].includes(item.status));
  const asked = run.content_contract?.asked ?? [];
  if (asked.length === 0 || !step) return [];
  try {
    const judged = judgeMeanings(JSON.parse(readRegular(path.join(dir, `evaluation/v${version}.json`))).meanings, { asked, screens });
    const same = JSON.stringify(judged.map(item => [item.id, item.verdict, item.verified, sha256(item.quote)])) === JSON.stringify(step.content_answers.map(item => [item.id, item.verdict, item.verified, item.quote_sha256]));
    return same && (version !== run.final_version || judged.every(item => item.verified || run.open_defects.some(defect => defect.key === `content|${item.id}`))) ? [] : [`content_v${version}:judgement_changed`];
  } catch { return [`content_v${version}:judgement_unreadable`]; }
}

/** 적힌 유형과 문구 규칙을 넣었다는 기록이 서로 맞는지. 실제로 넣은 자료 목록(context)과도 견준다. 이 기록이 없던 이전 실행은 보지 않는다. */
function copyConsistent({ copy, request_type: type, context = [], steps }) {
  if (!copy) return !type?.copy;
  const sent = kind => context.filter(item => item.kind === kind && item.injected).length, passed = kind => (copy.sections ?? []).filter(item => item.status === "PASS" && (item.id === "intro") === (kind === INTRO_KIND)).length;
  if (!type || copy.on !== copyNeed(type).on) return false;
  // 자료를 모으다 멈춘 실행은 아직 넣은 것이 없다.
  if (!steps.some(step => step.id === "knowledge" && step.status === "PASS")) return true;
  return copy.on === Array.isArray(copy.sections) && [COPY_KIND, INTRO_KIND].every(kind => sent(kind) === passed(kind)) && (copy.voice === "given") === (sent(VOICE_KIND) > 0);
}

/** 콘텐츠를 물은 실행이면 저장된 답과 화면 글(측정한 글, 없으면 시안 파일)로 다시 판정한다. 정본 원문은 기록에 없어 구절이 있었는지만 기록된 결과를 쓴다. 묻지 않던 이전 실행은 그대로 둔다. */
function checkCopy(dir, run, version, { screens }) {
  const step = run.steps.find(item => item.id === "evaluate" && item.version === version && ["PASS", "FAIL"].includes(item.status)), ids = copyIds(run.copy);
  if (!step) return [];
  if (ids.length === 0) return step.copy_answers === undefined ? [] : [`copy_v${version}:judgement_changed`];
  try {
    const output = JSON.parse(readRegular(path.join(dir, `evaluation/v${version}.json`))), images = run.steps.find(item => item.id === "render" && item.version === version).views.map(view => `${view}.png`);
    const judged = judgeCopy(output.content, { ids, images, readFiles: step.images_read, onScreen: shownOn(screens, readRegular(path.join(dir, `versions/v${version}/index.html`)).toString("utf8")), inSource: (_, index) => step.copy_answers.find(item => item.index === index)?.sourced === true }), defects = copyDefects(judged);
    const keys = run.selection && { [run.selection.from]: run.selection.inputs.before, [run.selection.to]: run.selection.inputs.after }[version];
    const same = JSON.stringify(copyRecord(judged)) === JSON.stringify(step.copy_answers) && !(defects.length > 0 && step.status === "PASS") && (!keys || defects.every(item => keys.includes(item.key)));
    return same && (version !== run.final_version || defects.every(item => run.open_defects.some(open => open.key === item.key && open.status === item.status))) ? [] : [`copy_v${version}:judgement_changed`];
  } catch { return [`copy_v${version}:judgement_unreadable`]; }
}

/** 앞선 판과 비교한 실행이면 저장된 답으로 다시 계산한다. 비교하지 않던 이전 실행은 그대로 둔다. */
function checkCompared(dir, run, step) {
  if (step?.compared_views === undefined) return [];
  try {
    const judged = judgeCompared(JSON.parse(readRegular(path.join(dir, `evaluation/v${step.version}.json`))).compared, step.compared_views.map(item => item.id), step.before_images_read);
    const same = judged.every((item, index) => item.verdict === step.compared_views[index].verdict);
    return same && (step.version !== run.final_version || judged.every(item => item.verdict === "none" || run.open_defects.some(defect => defect.key === `compared|${item.id}`))) ? [] : [`compared_v${step.version}:judgement_changed`];
  } catch { return [`compared_v${step.version}:judgement_unreadable`]; }
}

/** 두 판을 비교해 고른 실행이면 저장된 값으로 다시 고른다. 고칠 항목의 답은 평가 파일에서, 결함은 남은 기록에서 대조한다. */
function selectionKept(dir, run) {
  const answers = run.steps.filter(step => step.id === "evaluate" && step.fix_answers);
  const read = step => JSON.parse(readRegular(path.join(dir, `evaluation/v${step.version}.json`)));
  if (!answers.every(step => judgeFixes(read(step).compared, step.fix_answers.map(item => item.id)).every((item, index) => item.verdict === step.fix_answers[index].verdict)
    && (step.version !== run.final_version || step.fix_answers.every(item => item.verdict === "fixed" || run.open_defects.some(defect => defect.key === `compared|${item.id}`))))) return false;
  // 고른 기록 없이 고친 판을 쓴 것은 이 기록을 남기기 전의 실행이거나 지운 것이다. 답이 있으면 지운 것이다.
  if (!run.selection) return !answers.some(step => step.version === run.final_version);
  const { inputs, from, to, ...stored } = run.selection, step = run.steps.find(item => item.id === "evaluate" && item.version === to);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b), failed = version => Object.entries(run.steps.find(item => item.id === "evaluate" && item.version === version).gates).filter(([, status]) => status !== "PASS").map(([id]) => id);
  return same(chooseVersion(inputs), stored) && run.final_version === (stored.use === "previous" ? from : to) && (stored.use !== "previous" || run.revision_note === keptNote(stored))
    && same(inputs.fixes, (step.fix_answers ?? []).map(({ key, verdict }) => ({ key, verdict }))) && same(inputs.worse, (step.compared_views ?? []).filter(item => item.verdict === "worse").map(item => item.id))
    && same(stored.use === "previous" ? inputs.before : inputs.after, comparable(run.open_defects)) && failed(from).every(id => inputs.before.includes(id)) && failed(to).every(id => inputs.after.includes(id));
}

/** 근거 확인을 한 실행이면 적힌 인용과 기록된 판정이 서로 맞는지 본다. 이 확인이 없던 이전 기록은 그대로 둔다. */
function checkClaims(dir, run, step, known) {
  if (!step.claims) return [];
  try {
    const name = `versions/v${step.version}/claims.json`;
    // 남은 결함은 그 판의 평가까지 끝나야 정해진다. 평가가 예산·거부로 멈춘 실행은 위조가 아니라 끝나지 않은 것이다.
    const settled = step.version === run.final_version && run.steps.some(item => item.id === "evaluate" && item.version === step.version && ["PASS", "FAIL"].includes(item.status));
    const valid = claimsRecordValid({ bytes: known.has(name) ? readRegular(path.join(dir, name)) : null, recorded: step.claims, stepStatus: step.status, openDefects: settled ? run.open_defects : null });
    return valid ? [] : [`claims_v${step.version}:judgement_changed`];
  } catch { return [`claims_v${step.version}:judgement_unreadable`]; }
}

/** 기록된 파일이 모두 그대로인지, 측정 결과와 이미지가 그 HTML에서 나온 것인지 다시 계산한다. */
export function checkFiles(dir, run) {
  const reasons = [];
  const known = new Map(run.files.map(file => [file.path, file]));
  for (const file of run.files) {
    try {
      if (sha256(readRegular(path.join(dir, file.path))) !== file.sha256) reasons.push(`file_changed:${file.path}`);
    } catch { reasons.push(`file_missing:${file.path}`); }
  }
  for (const file of listFiles(dir)) if (file !== "run.json" && !known.has(file)) reasons.push(`file_unrecorded:${file}`);
  for (const step of run.steps.filter(item => item.id === "evaluate" && ["PASS", "FAIL"].includes(item.status))) {
    const views = run.steps.find(item => item.id === "render" && item.version === step.version)?.views ?? [];
    if (views.length === 0 || !views.every(view => step.images_read?.includes(`${view}.png`))) reasons.push(`evaluation_v${step.version}:images_not_read`);
  }
  for (const step of run.steps.filter(item => item.id === "checks" && item.defects_sha256)) {
    const base = `render/v${step.version}`;
    const tool = run.steps.find(item => item.id === "render" && item.version === step.version)?.tool;
    const measured = readMeasurement({
      dir: path.join(dir, base), configPath: path.join(dir, `${base}.config.json`), toolSha256: tool?.sha256,
      htmlSha256: known.get(`versions/v${step.version}/index.html`)?.sha256,
    });
    if (measured.problems.length > 0) { reasons.push(...measured.problems.map(problem => `measurement_v${step.version}:${problem}`)); continue; }
    const judged = judgeMeasurement({ ...measured, exitCode: tool?.exit });
    if (judged.notRun.length > 0 || defectsDigest(judged.defects) !== step.defects_sha256) reasons.push(`measurement_v${step.version}:judgement_changed`);
    reasons.push(...checkRequired(dir, run, step.version, judged.required), ...checkClaims(dir, run, step, known), ...checkContent(dir, run, step.version, judged.required), ...checkCopy(dir, run, step.version, judged.required), ...checkCompared(dir, run, run.steps.find(item => item.id === "evaluate" && item.version === step.version)));
  }
  return reasons;
}

/** HTML이 비었거나 중간에 끊겼는지. 받을 때와 전달할 때 같은 기준을 쓴다. */
export const htmlFinished = source => /<html[\s>]/i.test(source) && /<\/html>\s*$/i.test(source);

/**
 * 필수 산출물마다 지금 파일 → 렌더 → 이미지 → 평가가 같은 해시로 이어지는지 본다. 앞선 판이나 다른 파일의 증거는 인정하지 않는다.
 * 산출물 목록을 고정하지 않던 이전 기록은 그대로 둔다.
 */
export function checkDeliverables(dir, run, version) {
  if (run.deliverables === undefined) return { delivered: [], reasons: [] };
  const reasons = [], delivered = [];
  const known = new Map(run.files.map(file => [file.path, file.sha256]));
  const step = id => run.steps.find(item => item.id === id && item.version === version);
  const same = (a, b) => Array.isArray(a) && a.length > 0 && JSON.stringify(a) === JSON.stringify(b);
  if (!Array.isArray(run.deliverables) || run.deliverables.length === 0) return { delivered, reasons: ["deliverables_missing"] };
  const render = step("render"), evaluate = step("evaluate");
  for (const file of run.deliverables) {
    try {
      const bytes = readRegular(path.join(dir, `versions/v${version}/${file}`)), hash = sha256(bytes);
      if (!htmlFinished(bytes.toString("utf8"))) reasons.push(`deliverable_damaged:${file}`);
      if (known.get(`versions/v${version}/${file}`) !== hash || !same(render?.in, [hash])) reasons.push(`deliverable_not_the_checked_file:${file}`);
      delivered.push({ file, sha256: hash });
    } catch { reasons.push(`deliverable_missing:${file}`); }
  }
  if (!same(render?.out, render?.views?.map(view => known.get(`render/v${version}/${view}.png`))) || !same(evaluate?.in, render?.out)) reasons.push("evaluation_not_of_this_version");
  try {
    const name = `evaluation/v${version}.json`, bytes = readRegular(path.join(dir, name)), output = JSON.parse(bytes);
    if (!evaluate?.out?.some(item => item.path === name && item.sha256 === sha256(bytes))) reasons.push("evaluation_not_of_this_version");
    const failed = output.gates.some(gate => gate.status !== "PASS") || output.issues.some(issue => issue.severity === "must");
    if (!Object.keys(GATES).every(id => evaluate.gates[id] === output.gates.find(gate => gate.id === id).status) || (failed && evaluate.status === "PASS")) reasons.push("evaluation_changed");
  } catch { reasons.push("evaluation_unreadable"); }
  return { delivered, reasons: [...new Set(reasons)] };
}

/** 별도 결과물에 대한 저장된 답이 기록과 같고, 아니라고 확인되지 않은 답이 남은 결함에 있는지 본다. 인용이 맞는지는 기록된 결과를 쓴다. */
function outputAnswersKept(dir, run) {
  if (run.deliverables === undefined) return true;
  try {
    return run.steps.filter(step => step.id === "evaluate" && step.version <= run.final_version && ["PASS", "FAIL"].includes(step.status)).every(step => {
      const { outputs, first_attempt_outputs: earlier = [] } = JSON.parse(readRegular(path.join(dir, `evaluation/v${step.version}.json`)));
      const same = (list, quote) => JSON.stringify(list.map(item => [item.id, item.verdict, quote(item), item.from_attempt ?? null]));
      return same(collectAnswers(outputs, run.request_words, earlier), item => sha256(item.quote)) === same(step.output_answers, item => item.quote_sha256)
        && answerDefects(step.output_answers, run.request_outputs).every(item => run.open_defects.some(defect => defect.key === item.key));
    });
  } catch { return false; }
}

/** 받지 않은 파일, 없는 파일, 다른 결과물 요청은 최종 판까지 남은 결함에 있어야 한다. */
function deliverableDefectsKept(run) {
  if (run.deliverables === undefined || !run.steps.some(step => step.id === "evaluate" && step.version === run.final_version && ["PASS", "FAIL"].includes(step.status))) return true;
  const wanted = [...requestDefects(run.request_outputs), ...run.steps.filter(step => ["produce", "revise"].includes(step.id) && step.version <= run.final_version).flatMap(step => deliverableDefects({ dropped: step.files_dropped, absent: step.files_claimed_absent }))];
  return wanted.every(item => run.open_defects.some(defect => defect.key === item.key));
}

/**
 * 구조안을 요구한 실행이면 저장된 구조안과 평가 답으로 다시 계산해 기록·남은 결함·판 고르기와 같은지 본다.
 * 인용이 원문에 있었는지는 자료 원문이 기록에 없어 기록된 결과를 쓰되, 근거라고 적지 않은 칸이 근거로 바뀌었는지는 본다.
 * 구조안을 요구하지 않던 이전 기록에는 구조안 파일이 없어야 그대로 둔다.
 */
function planKept(dir, run) {
  const file = `versions/v1/${PLAN_FILE}`, stored = run.files.find(item => item.path === file);
  const steps = run.steps.filter(step => step.id === "evaluate" && ["PASS", "FAIL"].includes(step.status)), produced = run.steps.find(step => step.id === "produce");
  if (!run.ux_plan?.required) return !stored && !produced?.plan && steps.every(step => !step.plan_sha256);
  if (!produced?.plan) return !stored && produced?.status !== "PASS" && steps.length === 0;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  try {
    const { plan } = produced, saved = readPlan(readRegular(path.join(dir, file)), basis => ["request", "source"].includes(basis), run.copy);
    // 인용이 모두 맞다고 보고 읽은 값보다 기록이 더 강할 수는 없다. 같거나, 확인되지 않아 가정으로 낮아진 것이다.
    const items = plan.items.length === saved.items.length && saved.items.every(({ id, said, basis }, index) => { const row = plan.items[index]; return row.id === id && row.said === said && (row.basis === basis || (row.basis === "assumption" && ["request", "source"].includes(said))); });
    if (!items || plan.path !== file || plan.sha256 !== stored?.sha256 || plan.decision !== saved.decision || plan.assumptions !== saved.assumptions.length || plan.questions !== saved.questions.length || !["yes", "no", "unknown"].includes(plan.written_before_html)) return false;
    const stopped = run.halt?.step === "produce" && run.halt.reason === "owner_decision_needed" && run.halt.result === "BLOCKED";
    if (saved.decision === "owner") return stopped && produced.status === "BLOCKED" && !run.files.some(item => item.path.endsWith("/index.html"));
    if (stopped) return false;
    return steps.every(step => {
      const output = JSON.parse(readRegular(path.join(dir, `evaluation/v${step.version}.json`)));
      const seen = { images: run.steps.find(item => item.id === "render" && item.version === step.version).views.map(view => `${view}.png`), readFiles: step.images_read };
      const answers = judgePlan(output.plan, seen), quality = judgeQuality(output.quality, seen), defects = [...planDefects(answers), ...qualityDefects(quality)];
      const keys = run.selection && { [run.selection.from]: run.selection.inputs.before, [run.selection.to]: run.selection.inputs.after }[step.version];
      return step.plan_sha256 === stored.sha256 && same(answerRecord(answers), step.plan_answers) && same(answerRecord(quality), step.quality_answers) && !(defects.length > 0 && step.status === "PASS")
        && (!keys || defects.every(item => keys.includes(item.key)))
        && (step.version !== run.final_version || defects.every(item => run.open_defects.some(open => open.key === item.key && open.status === item.status)));
    });
  } catch { return false; }
}

/** 멈춘 수정을 두고 앞선 판을 전달한 기록이면, 그럴 수 있는 경우였는지와 실제로 멈춘 단계가 맞는지 본다. */
function stoppedRevisionValid(run) {
  const stop = run.revision_stop;
  if (run.revision_note !== STOPPED_NOTE) return stop === undefined;
  const step = run.steps.find(item => item.id === stop?.step && item.version === stop.version);
  return step?.status === "NOT_RUN" && step.reason === stop.reason && stop.version > run.final_version && onlyVisualLeft(run.open_defects);
}

export function readRun(dir) {
  const bytes = readRegular(path.join(dir, "run.json"));
  const run = JSON.parse(bytes);
  if (run?.schema !== 1 || run.workflow?.id !== WORKFLOW.id || !Array.isArray(run.steps) || !Array.isArray(run.files)) throw new Error("run.json format");
  return { run, bytes };
}

/** 빠진 제품 자료는 남은 결함에 있거나, 저장된 평가 답이 "이번 요청에 영향 없음"이어야 한다. 요청문 인용이 맞는지는 기록된 결과를 쓴다. */
function contextGapsValid(dir, run) {
  const step = run.steps.find(item => item.id === "evaluate" && item.version === run.final_version && ["PASS", "FAIL"].includes(item.status));
  const gaps = run.context_gaps ?? [];
  if (!step || gaps.length === 0) return true;
  try {
    // 평가 AI가 묻지 않은 자료까지 답할 수 있다. 실행 때처럼 물은 자료의 답만 본다.
    const asked = gaps.filter(gap => gap.registered === false && gap.needed !== false).map(gap => gap.kind);
    // 묻지 않아도 되는 것은 부분 수정의 전략 자료뿐이다.
    if (gaps.some(gap => gap.needed === false && !(gap.kind === "strategy" && run.request_type?.value === "partial"))) return false;
    const written = asked.length > 0 ? JSON.parse(readRegular(path.join(dir, `evaluation/v${step.version}.json`))).context : [];
    const same = JSON.stringify((asked.length > 0 ? collectGapAnswers(written, asked) : []).map(item => [item.id, item.verdict, sha256(item.quote)]).sort()) === JSON.stringify((step.context_answers ?? []).map(item => [item.id, item.verdict, item.quote_sha256]).sort());
    return same && gaps.every(gap => contextCleared(gap, step.context_answers) || run.open_defects.some(defect => defect.key === `context|${gap.kind}`));
  } catch { return false; }
}

/** 근거 알림에 "괜찮음"이라고 답하지 않은 것은 남은 결함에 있어야 한다. 답을 저장된 평가에서 다시 찾아 본다. 산출물 확인 전의 기록은 그대로 둔다. */
function claimAnswersKept(dir, run) {
  const step = run.steps.find(item => item.id === "evaluate" && item.version === run.final_version && ["PASS", "FAIL"].includes(item.status));
  if (run.deliverables === undefined || !step) return true;
  try {
    const { notices } = JSON.parse(readRegular(path.join(dir, `evaluation/v${step.version}.json`)));
    const asked = run.steps.find(item => item.id === "checks" && item.version === step.version)?.claims?.notices ?? [];
    return asked.length === step.claim_answers.length && step.claim_answers.every((item, index) => item.id === asked[index].id
      && (item.verdict === "ok" ? notices.some(notice => notice.check === "claim" && notice.view === item.id && notice.verdict === "ok" && notice.reason.trim() !== "")
        : run.open_defects.some(defect => defect.key === `notice|claim|${item.id}`)));
  } catch { return false; }
}

/** 전문 기준 기록. 이 기록이 없던 예전 실행은 그대로 통과하고, 있으면 id·상태·이유·해시 형식만 확인한다. */
const EXPERT_STATUS = ["PASS", "SKIPPED", "NOT_RUN"];
export function expertRulesValid(run) {
  return [run.expert_rules, run.evaluation_rules].every(rules => rules === undefined || ruleRowsValid(rules));
}
function ruleRowsValid(rules) {
  return Array.isArray(rules) && rules.every(row => row !== null && typeof row === "object" && !Array.isArray(row)
    && typeof row.id === "string" && typeof row.label === "string" && EXPERT_STATUS.includes(row.status)
    && (row.reason === null || row.reason === undefined || typeof row.reason === "string")
    && (row.sha === null || row.sha === undefined || /^[0-9a-f]{40,64}$/.test(row.sha)));
}

// ---- 파일로 준 전문 지식: 제공함, 읽음, 반영됨을 섞지 않는다 ----

export const FILE_READ = ["full", "partial", "not_read", "unknown"];
/** 결과에 반영됐는지는 기계가 판정하지 않는다. 기록에는 이 값 말고 다른 값을 쓸 수 없다. */
export const NOT_JUDGED = "확인 안 함";
/**
 * 읽기 응답이 돌려준 줄을 원문과 대조한다. 글이 있는 줄이 모두 같은 번호로 나와야 "전체"다.
 * AI가 고친 뒤의 읽기, 원문과 다른 줄은 세지 않는다. 읽었다는데 원문 줄을 하나도 확인하지 못하면 "알 수 없음"이다.
 */
export function judgeFileRead({ name, text }, reads) {
  if (!Array.isArray(reads)) return "unknown";
  const mine = reads.filter(read => read.path === name && !read.edited);
  if (mine.length === 0) return "not_read";
  const source = text.split("\n").map(line => line.replace(/\r$/, "")), seen = new Set();
  for (const read of mine) for (const [number, line] of read.lines) if (source[number - 1] === line) seen.add(number - 1);
  if (seen.size === 0) return "unknown";
  return source.every((line, index) => line.trim() === "" || seen.has(index)) ? "full" : "partial";
}

/** 파일 기록. 이 기록이 없던 예전 실행은 그대로 통과한다. 제공하지 않은 파일이나 하지 않은 호출의 읽음, 반영됐다는 판정은 깨진 기록이다. */
export function expertFilesValid(run) {
  const rows = Array.isArray(run.expert_rules) ? run.expert_rules : [];
  if (rows.some(row => row?.via !== undefined && !["prompt", "file"].includes(row.via))) return false;
  const viaFile = rows.filter(row => row?.via === "file").map(row => row.id), files = run.expert_files?.files ?? [], uses = run.expert_file_use ?? [];
  if (!Array.isArray(files) || !Array.isArray(uses) || JSON.stringify([...viaFile].sort()) !== JSON.stringify(files.map(file => file.id).sort())) return false;
  const given = files.map(file => file.name);
  return files.every(file => /^references\/[a-z0-9-]+\.md$/.test(file.name) && /^[0-9a-f]{64}$/.test(file.sha256) && /^[0-9a-f]{40,64}$/.test(file.sha))
    && uses.every(use => use.applied === NOT_JUDGED && Array.isArray(use.files) && JSON.stringify(use.files.map(file => file.name)) === JSON.stringify(given)
      && use.files.every(file => FILE_READ.includes(file.read) && ["same", "changed", "missing"].includes(file.after))
      && (run.ai_calls ?? []).some(call => call.step === `${use.step}-v${use.version}` && call.attempt === use.attempt && call.status !== "NOT_RUN"));
}

/** 최종 판까지의 평가에 적힌 규칙 충돌은 모두 남은 결함에 있어야 한다. 이 기준을 넣기 전의 기록은 그대로 둔다. */
function ruleConflictsKept(dir, run) {
  if (!Array.isArray(run.expression_rules)) return true;
  try {
    return run.steps.filter(step => step.id === "evaluate" && step.version <= run.final_version && ["PASS", "FAIL"].includes(step.status))
      .every(step => ruleConflicts(JSON.parse(readRegular(path.join(dir, `evaluation/v${step.version}.json`)))).every(item => run.open_defects.some(defect => defect.key === item.key)));
  } catch { return false; }
}

/** 하나라도 어긋나면 INVALIDATED. 끝나지 않은 실행은 INCOMPLETE다. */
/** 그림 열람 기록: 전달한 그림만 적고, 상태는 read·not_read·unknown 가운데 하나다. 전달하지 않은 그림을 읽었다고 적으면 깨진 기록이다. */
export function referenceUseValid(run) {
  const states = ["read", "not_read", "unknown"];
  // 열람 기록은 실제로 전달한 이름에만 붙는다. 전달하지 않은 그림을 읽었다고 적으면 깨진 기록이다.
  const delivered = new Set((run.references?.delivered ?? []).map(item => item.name));
  return (run.reference_use ?? []).every(use => Array.isArray(use.images) && use.images.every(item => item.delivered === true && delivered.has(item.name) && states.includes(item.read)));
}

/** 실행 종류. 실행기 목록이 정한 실제 실행(production)인지, 시험용 실행(test)이나 평가만 한 실행(evaluation_only)인지, 알 수 없는지(unknown)·호출이 없는지(none)를 나눈다. runtime과 served_models를 함께 본다. */
export function runKind(run) {
  const executed = (run.ai_calls ?? []).filter(call => call.status !== "NOT_RUN");
  if (executed.length === 0) return "none";
  if (executed.some(call => typeof call.runtime !== "string" || !Array.isArray(call.served_models))) return "unknown";
  if (executed.some(call => !realRuntime(call.runtime))) return "test";
  // 모델 이름이 실행기의 형식과 다르면 알 수 없는 것이므로 시험용으로 본다.
  if (executed.some(call => call.served_models.some(name => !realRuntime(call.runtime).modelPattern.test(name)))) return "test";
  // 제작·평가 호출 모두 형식이 맞는 모델이 하나 이상 있어야 판단한다. 비었으면 종류를 알 수 없다.
  if (executed.some(call => call.served_models.length === 0)) return "unknown";
  const produced = executed.filter(call => !String(call.step).startsWith("evaluate"));
  if (produced.length === 0) return "evaluation_only";
  return "production";
}

export function verifyRun(runDir) {
  const invalid = (reasons, run = null) => ({ status: "INVALIDATED", reasons, run });
  let dir, run, bytes;
  try { dir = fs.realpathSync(runDir); ({ run, bytes } = readRun(dir)); } catch { return invalid(["run_record_unreadable"]); }
  try {
    if (run.result === null || run.finished_at === null) return { status: "INCOMPLETE", reasons: ["run_not_finished"], run };
    const reasons = [];
    if (run.run_id !== path.basename(dir)) reasons.push("run_id_mismatch");
    try {
      const seal = JSON.parse(readRegular(path.join(dir, "..", "..", "seals", `${path.basename(dir)}.json`)));
      if (seal.run_sha256 !== sha256(bytes)) reasons.push("run_record_changed");
    } catch { reasons.push("seal_missing"); }
    reasons.push(...checkFiles(dir, run));
    if (!contextGapsValid(dir, run)) reasons.push("context_gap_changed");
    if (!expertRulesValid(run)) reasons.push("expert_rules_invalid");
    if (!expertFilesValid(run)) reasons.push("expert_files_invalid");
    if (!referenceUseValid(run)) reasons.push("reference_record_invalid");
    if (!claimAnswersKept(dir, run)) reasons.push("claim_answer_changed");
    if (!ruleConflictsKept(dir, run)) reasons.push("rule_conflict_changed");
    if (!outputAnswersKept(dir, run)) reasons.push("output_answer_changed");
    if (["DELIVERED", "DELIVERED_WITH_LIMITS"].includes(run.result) && !(run.content_contract?.open ?? []).every(key => run.open_defects.some(defect => defect.key === key))) reasons.push("content_decision_changed");
    if (!copyConsistent(run)) reasons.push("copy_type_mismatch");
    if (!planKept(dir, run)) reasons.push("plan_record_changed");
    if (!stoppedRevisionValid(run)) reasons.push("revision_stop_changed");
    if (!selectionKept(dir, run)) reasons.push("selection_changed");
    if (!deliverableDefectsKept(run)) reasons.push("deliverable_defect_changed");
    if (run.deliverables !== undefined && ["DELIVERED", "DELIVERED_WITH_LIMITS"].includes(run.result)) {
      const { delivered, reasons: problems } = checkDeliverables(dir, run, run.final_version);
      const recorded = run.steps.find(step => step.id === "deliver" && step.version === run.final_version)?.delivered;
      reasons.push(...problems, ...(JSON.stringify(recorded) === JSON.stringify(delivered) ? [] : ["delivery_record_changed"]));
    }
    if (run.product_applied !== false) reasons.push("product_applied_changed");
    if (decideResult({ steps: run.steps, finalVersion: run.final_version, openDefects: run.open_defects, halt: run.halt, deliverables: run.deliverables }) !== run.result) reasons.push("result_mismatch");
    if (reasons.length > 0) return invalid(reasons, run);
    const kind = runKind(run);
    // 가짜 AI나 평가만 한 실행은 결과가 완료여도 완료로 내지 않는다. 옛 기록은 종류를 모르니 결과를 바꾸지 않고 종류를 "확인 안 됨"으로 보여 준다.
    // 새 형식 기록인데 종류를 판단할 수 없으면(모델 기록 없음) 완료로 내지 않는다. 옛 기록은 결과를 바꾸지 않는다.
    const newStyle = (run.ai_calls ?? []).some(call => typeof call.runtime === "string");
    if (["DELIVERED", "DELIVERED_WITH_LIMITS"].includes(run.result) && (kind === "test" || kind === "evaluation_only" || (kind === "unknown" && newStyle))) return { status: "INCOMPLETE", reasons: [], run };
    return { status: run.result, reasons: [], run };
  } catch { return invalid(["run_record_malformed"], run); }
}
