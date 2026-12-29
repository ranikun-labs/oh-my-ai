// 디자인 전용: 각 단계가 실제로 하는 일. AI 호출 방법(adapter)과 측정 실행(measure)은 밖에서 받는다.
// 범용 후보: AI 작업 폴더 격리와 일반 파일만 회수하는 규칙.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FormatError, budgetFor, callWithFormatRetry, createBudget } from "./ai-step.mjs";
import {
  BlockedError, collectContext, contextDoubts, collectKnowledge, createSourceReader, git, loadConfig, measureInput, productRepos, sha256, snapshotRepos,
} from "./context.mjs";
import { askedMeanings, contentDefects, contractRecord, textChanges } from "./content.mjs";
import { claimSources, judgeClaims, parseClaims, planSources, productSources, supportedBy, voiceSources } from "./claims.mjs";
import { MOCKUP, claimedButAbsent, deliverableDefects, droppedFiles, otherOutputs, outputWords, requestDefects, requiredDeliverables, separateAnswers } from "./deliverables.mjs";
import { NOT_JUDGED, REPO_ROOT, checkDeliverables, checkFiles, createRunRecord, htmlFinished, judgeFileRead } from "./evidence.mjs";
import {
  buildMeasureConfig, buildViews, pickDefectImages, defectsDigest, extractMeasureTool, judgeMeasurement, matchExceptions, probeMeasure, readMeasurement, readRegular, runMeasure,
  unmeasured,
} from "./measure.mjs";
import { EXPERT_FILE_DIR, addLateMotionRules, withdrawExpertFiles, lateMotionPending, lateMotionSizes, motionFacts, craftBlock, craftPlan, craftRecord, expertFacts, readCraft } from "./context.mjs";
import { NOT_VERIFIABLE, acceptEvaluation, addEvaluationRules, beforeName, evaluationChars, fixId, choiceReason, compositionOf, evaluatePrompt, evaluationDocuments, askedSchema, isGoal, producePrompt, productFacts, referenceNote, revisePrompt } from "./prompts.mjs";
import { COPY_ITEMS, PLAN_FILE, planOrder, planRecord, readPlan } from "./plan.mjs";
import { copyIds } from "./copy.mjs";
import { runWorkflow } from "./workflow.mjs";
import { ExternalError, externalBlock, resolveForm, screenSignals, selectExternal } from "./external.mjs";
import { limitKey } from "./human.mjs";

/** 수정 AI에게 주는 그림의 상한. 넘친 상태는 기록과 요약에 남긴다. */
const MAX_REVISE_IMAGES = 4;

const MAX_HTML = 3 * 1024 * 1024;
const MAX_EXCEPTIONS = 64 * 1024;
const MAX_CLAIMS = 256 * 1024;
const MAX_PLAN = 32 * 1024;
const MAX_STATEMENT = 2000;
const MAX_REQUEST = 20000;

const activeScratch = new Set();
/** 신호로 끝날 때 이번 프로세스가 만든 임시 폴더만 지운다. */
export function removeActiveScratch() {
  for (const dir of activeScratch) fs.rmSync(dir, { recursive: true, force: true });
}

const isGitRepo = repo => { try { git(repo, ["rev-parse", "--show-toplevel"]); return true; } catch { return false; } };

/** AI 폴더에서 일반 파일 하나만 가져온다. 링크로 바깥 파일을 가리키거나 너무 크면 거절한다. */
export function takeFile(dir, name, maxBytes) {
  const file = path.join(dir, name);
  let stat;
  try { stat = fs.lstatSync(file); } catch { return null; }
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`unsafe_output_file:${name}`);
  if (stat.size > maxBytes) throw new Error(`output_file_too_large:${name}`);
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(descriptor);
    if (opened.ino !== stat.ino || opened.nlink !== 1 || opened.size > maxBytes) throw new Error(`unsafe_output_file:${name}`);
    return fs.readFileSync(descriptor);
  } finally { fs.closeSync(descriptor); }
}

/** 구조안을 요구한 제작이면 먼저 읽는다. Owner 결정을 기다린다고 했으면 시안을 받지 않는다. */
function acceptPlanned(dir, result, given, supports, copy) {
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("unsafe_work_dir");
  const bytes = takeFile(dir, PLAN_FILE, MAX_PLAN);
  let plan = null, problem = null;
  try { plan = readPlan(bytes, supports, copy); } catch (error) { problem = error; }
  const planned = { bytes, plan, order: planOrder(result.filesOpened) };
  if (plan?.decision === "owner") return { planned };
  // 안전하지 않은 시안 파일은 구조안이 없어도 먼저 거절한다. 형식 오류로 다시 부르지 않는다.
  const mockup = acceptMockup(dir, result.output, [...given, PLAN_FILE]);
  if (problem) throw problem;
  return { ...mockup, planned };
}

function acceptMockup(dir, output, given = []) {
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("unsafe_work_dir");
  const html = takeFile(dir, MOCKUP, MAX_HTML);
  if (html === null) throw new FormatError("index_html_missing");
  if (!htmlFinished(html.toString("utf8"))) throw new FormatError("index_html_unfinished");
  const proposal = takeFile(dir, "exceptions.json", MAX_EXCEPTIONS);
  const statement = typeof output === "string" ? output.trim().slice(0, MAX_STATEMENT) : "", dropped = droppedFiles(dir, given);
  return { html, proposal, claims: takeFile(dir, "claims.json", MAX_CLAIMS), statement, dropped, absent: claimedButAbsent(statement, dropped) };
}

/** 작업 폴더에 둔 전문 지식 파일이 정본에서 읽은 글과 같은지. 폴더에서 다시 읽어 본다. */
export function expertFileState(dir, file) {
  try { const bytes = takeFile(dir, file.name, Number.MAX_SAFE_INTEGER); return bytes === null ? "missing" : sha256(bytes) === file.sha256 ? "same" : "changed"; } catch { return "changed"; }
}
function expertFileProblem(dir, files) {
  for (const file of files) { const state = expertFileState(dir, file); if (state !== "same") return `expert_file_${state}:${file.name}`; }
  return null;
}

const HALT_BY_AI = { DENIED: "BLOCKED", BUDGET: "INCOMPLETE", UNKNOWN: "INCOMPLETE" };

/** AI 호출이 성공하지 못했을 때의 단계 결과. 아직 시안이 없으면 FAILED, 시안이 있으면 INCOMPLETE다. */
const aiFailure = (call, { hasMockup }) => (call.status === "INPUT"
  // 넣어 줄 파일이 온전하지 않아 부르지 않았다. 첫 제작이면 막힘이고, 수정이면 앞 판을 두고 끝나지 않은 것이다.
  ? { status: hasMockup ? "NOT_RUN" : "BLOCKED", reason: call.reason, halt: hasMockup ? "INCOMPLETE" : "BLOCKED" }
  : {
    status: call.status === "DENIED" ? "BLOCKED" : "NOT_RUN", reason: `ai_${call.status.toLowerCase()}:${call.reason}`,
    halt: HALT_BY_AI[call.status] ?? (hasMockup ? "INCOMPLETE" : "FAILED"),
  });

function runnerVersion() {
  try {
    return { runner_sha: git(REPO_ROOT, ["rev-parse", "HEAD"]).trim(), runner_modified: git(REPO_ROOT, ["status", "--porcelain", "--", "scripts/design-agent"]).trim() !== "" };
  } catch { return { runner_sha: null, runner_modified: null }; }
}

const readRequest = request => {
  if (typeof request !== "string" || request.trim() === "") throw new BlockedError("request_missing", "요청 내용이 비어 있습니다.");
  if (request.length > MAX_REQUEST) throw new BlockedError("request_too_large", `요청은 ${MAX_REQUEST}자까지입니다.`);
  return request;
};

/** 사람이 읽는 context 출력에만 쓰는 전문 기준 목록. JSON 출력에는 들어가지 않는다(키·값 고정). */
export const HUMAN_EXPERT = Symbol("human expert rules");

/** AI를 부르지 않고 정본·색·지식을 읽을 수 있는지만 확인한다. 아무 파일도 남기지 않는다. */
export function previewContext({ configPath, productId, screenId, request = "" }) {
  const config = loadConfig(configPath);
  const reader = createSourceReader(config);
  const context = collectContext({ config, reader, productId, screenId, request });
  const knowledge = collectKnowledge({ config, context, request });
  return {
    product: productId, screen: screenId, name: context.product.name.expected, modes: context.product.modes, states: context.screen.states, missing: context.missing, gaps: context.gaps, request_outputs: otherOutputs(request), required: context.required.length, content_contract: contractRecord(context.content),
    colors: { light: Object.keys(context.colors.light).length, dark: Object.keys(context.colors.dark).length, alpha: context.colors.alpha, unresolved: context.colors.unresolved },
    request_type: context.requestType, ux_plan: context.uxPlan, copy: context.copy, blind_test: context.blind, omitted_sources: context.omitted, experience: knowledge.experience, expression_rules: knowledge.expression, required_rules: context.requiredRules ?? [], input: measureInput({ context, request, limit: config.limits.contextChars }),
    sources: context.bundle.provenance(), views: buildViews(context).map(view => view.id), ai_calls: 0,
    [HUMAN_EXPERT]: knowledge.expert,
  };
}

/** 디자인 작업 1건을 처음부터 끝까지 진행한다. adapter와 measure를 바꿔 끼울 수 있다. */
export async function runDesign({ configPath, productId, screenId, request, adapter, model, effort, stateRoot, deliverables: declared, measure = runMeasure, onProgress = () => {}, onContext = () => {}, externalRoot }) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "design-agent-")));
  activeScratch.add(scratch);
  let config = null, early = null, repos = [], before = [];
  try {
    try {
      config = loadConfig(configPath);
      if (Object.hasOwn(config.products, productId)) { repos = productRepos(config, productId); before = snapshotRepos(repos); }
    } catch (error) {
      if (!(error instanceof BlockedError)) throw error;
      early = error;
    }
    // 기록 위치는 제품 저장소와 design-system 저장소 안에 둘 수 없다. 없는 저장소는 context 단계가 BLOCKED로 알린다.
    const readOnly = [...repos, config?.designSystem.repo].filter(repo => repo && isGitRepo(repo));
    const record = createRunRecord({ stateRoot, protectedRepos: readOnly });
    const { run } = record;
    Object.assign(run.workflow, runnerVersion());
    Object.assign(run, {
      product: productId, screen: screenId, request: { sha256: sha256(String(request ?? "")), chars: String(request ?? "").length },
      config_sha256: config?.sha256 ?? null, repos_root: config?.repos_root ?? null, limits: config?.limits ?? null, not_verifiable: NOT_VERIFIABLE,
      approval: { type: "mockup", status: "NOT_REQUIRED", reason: "완성 HTML 시안 실행. 제품 반영 승인이 아님" },
    });
    // 무엇을 내야 끝난 것인지는 AI를 부르기 전에 정하고 도중에 바꾸지 않는다.
    try { run.deliverables = requiredDeliverables(declared); } catch (error) {
      if (!(error instanceof BlockedError)) throw error;
      run.deliverables = Array.isArray(declared) ? declared.map(String) : [];
      early ??= error;
    }
    const requestText = typeof request === "string" ? request.slice(0, MAX_REQUEST) : "";
    run.request_outputs = otherOutputs(requestText);
    run.request_words = outputWords(requestText);
    const limits = config?.limits;
    const budget = limits && createBudget({ totalUsd: limits.totalUsd, totalMs: limits.totalTimeoutSec * 1000 });
    const measureMs = () => Math.min(limits.measureTimeoutSec * 1000, budget.remainingMs());
    let context, tool, plan = null, folders = 0;
    const versions = {};

    const onRecord = entry => { if (!run.ai_calls.includes(entry)) run.ai_calls.push(entry); record.save(); };
    // AI 폴더는 실행 기록 폴더 밖에 매번 새로 만든다.
    const workDir = (files, expert) => {
      const dir = path.join(scratch, `work-${folders += 1}`);
      fs.mkdirSync(dir, { mode: 0o700 });
      for (const [name, bytes] of files) fs.writeFileSync(path.join(dir, name), bytes, { mode: 0o600 });
      // 쓰지 못한 파일은 부르기 직전의 확인이 찾아 그 시도를 막는다.
      if (expert.length > 0) try { fs.mkdirSync(path.join(dir, EXPERT_FILE_DIR), { mode: 0o700 }); for (const file of expert) fs.writeFileSync(path.join(dir, file.name), file.text, { mode: 0o600 }); } catch { /* 아래 확인이 이유를 남긴다 */ }
      return dir;
    };
    // 제작·수정에만 주는 전문 지식 파일. 제공한 것과 읽은 것, 반영된 것을 따로 적는다. 평가에는 파일도 기록도 넘기지 않는다.
    const expertFiles = () => context.expertFiles ?? [];
    const noteExpertFiles = () => { if (context.evaluation) run.expert_files = { toc_chars: context.expertToc.length, files: expertFiles().map(({ text, use, ranges, ...file }) => file) }; };
    const noteFileReads = (step, version, expert) => (result, dir, attempt) => {
      if (expert.length > 0) run.expert_file_use = [...(run.expert_file_use ?? []), { step, version, attempt, files: expert.map(file => ({ name: file.name, read: judgeFileRead(file, result.textReads), after: expertFileState(dir, file) })), applied: NOT_JUDGED }];
    };
    const callAi = async ({ step, version, prompt, files = [], expert = [], allowedTools, schema, maxUsd, reserveUsd, accept }) => {
      const name = `${step}-v${version}`;
      const call = await callWithFormatRetry({
        adapter, budget, onRecord, prepare: () => workDir(files, expert), inspect: dir => expertFileProblem(dir, expert), observe: noteFileReads(step, version, expert), accept,
        request: { step: name, prompt, allowedTools, schema, maxUsd, reserveUsd, timeoutMs: limits.timeoutSec * 1000, maxOutputTokens: limits.maxOutputTokens, model, effort },
      });
      // 외부 원문 블록을 넣은 호출만 "보냄"을 적는다. 요청하지 않은 시도는 no, 알 수 없으면 unknown이다. 읽었는지·썼는지는 적지 않는다.
      if (run.external?.prompts?.some(item => item.step === name && item.chars > 0)) for (const entry of run.ai_calls.filter(item => item.step === name)) entry.external_sent ??= entry.status === "NOT_RUN" ? "no" : entry.status === "UNKNOWN" ? "unknown" : "yes";
      return call;
    };
    // 제작·수정이 받는 전문 지식과 승인 그림. 평가에는 넘기지 않는다. 그림은 전달한 것만 적고 읽었는지는 AI가 실제로 연 기록만 본다.
    const craftFor = (mode, version, goal = false) => {
      const facts = expertFacts({ bundle: context.bundle, context, request });
      context.craftFile ??= readCraft();
      const craft = { mode, plan: craftPlan({ mode, requestType: context.requestType.value, motion: facts.motionCode || facts.motionAsked, goal, intro: facts.intro, file: context.craftFile }), file: context.craftFile };
      run.craft = [...(run.craft ?? []), craftRecord(craft, { step: mode, version })];
      return craftBlock(craft);
    };
    // 외부 전문 지침. 기본은 꺼짐이라 빈 문자열이다. 켜졌을 때만 작업에 맞는 발췌를 요청문에 넣고, 고른 것·넣은 것·뺀 것을 기록한다.
    const externalFor = (step, version, goal, html = null) => {
      if (!context.external) return "";
      const { loaded, targetChars } = context.external;
      const facts = expertFacts({ bundle: context.bundle, context, request });
      // 화면 설정이 없으면 화면 원본의 강한 신호만 본다. 앱 틀과 요청문은 보지 않는다.
      const sourceText = context.bundle.wholeTexts(["screen"]).join("\n");
      const resolved = resolveForm({ setting: context.screen.form, html: [html ?? "", sourceText].join("\n") });
      const motion = Boolean(facts.motionCode || facts.motionAsked || (html !== null && motionFacts(html).none === false));
      const loading = context.screen.states.includes("loading");
      const signals = screenSignals([request, sourceText, html ?? ""].join("\n"));
      const plan = selectExternal(loaded, { step, requestType: context.requestType.value, surface: context.screen.surface, goal, form: resolved.form, motion, loading, ...signals });
      // 수정 단계에서 생길 수 있는 가장 큰 필수 목록(폼·움직임 모두)과 우리 움직임 절 몫을 미리 잡는다. 넘으면 AI를 부르기 전에 멈춘다.
      const worst = selectExternal(loaded, { step: "revise", requestType: context.requestType.value, surface: context.screen.surface, goal: true, form: true, motion: true, loading }).required;
      // 움직임 절 몫은 제작 전 첫 호출에서 한 번만 잰다. 이후 단계는 아직 안 넣은 몫만 남겨 두고, 넣은 절은 base에서 이미 센다.
      context.lateSizes ??= lateMotionSizes({ config, context });
      const reserve = lateMotionPending({ sizes: context.lateSizes, context });
      const blockNow = () => externalBlock(loaded, plan, { base: measureInput({ context, request, limit: Infinity }).chars - (context.externalChars ?? 0), contextChars: limits.contextChars, targetChars, runId: run.run_id, reserve, worst });
      // 상한·선택 오류(ExternalError)는 아래 haltOnExternal이 AI를 부르기 전 막힘(BLOCKED)으로 바꾼다.
      let block;
      try { block = blockNow(); } catch (error) {
        // 파일 목차 때문에 지금까지 되던 실행이 멈추면 안 된다. 제작 전이면 목차와 파일을 거두고 한 번 더 재 본다. 그래도 넘으면 처음 이유로 멈춘다.
        const toc = context.expertToc;
        if (step !== "produce" || !toc) throw error;
        context.expertToc = "";
        try { block = blockNow(); } catch { context.expertToc = toc; throw error; }
        withdrawExpertFiles(context, "외부 지침의 필수 자료를 넣으면 목차를 넣을 자리가 없어 목차와 파일을 모두 주지 않음");
        noteExpertFiles();
        Object.assign(run, { expert_rules: context.expert, input: measureInput({ context, request, limit: limits.contextChars }) });
      }
      const empty = plan.required.length === 0 && plan.help.length === 0;
      if (!empty) context.externalChars = Math.max(context.externalChars ?? 0, block.chars);
      run.external = { enabled: true, hashes: loaded.hashes, reserve_chars: reserve, prompts: [...(run.external?.prompts ?? []), { step: `${step}-v${version}`, form: resolved.form, form_conflict: resolved.conflict, form_signal: resolved.signal, motion, motion_read: html === null ? "해당 없음" : motionFacts(html).status, table: plan.table, required: plan.required, help_used: block.used, dropped: block.dropped, irrelevant: block.irrelevant, delivered: block.delivered, chars: empty ? 0 : block.chars, ...(empty ? { reason: "넣을 전문 지침 없음" } : {}), read: "확인 안 함", used: "확인 안 함" }] };
      return empty ? "" : block.text;
    };
    // 그림은 맥락 단계가 고른 것만 쓴다. 고르지 않았으면 빈 목록이라 요청문과 작업 폴더가 예전과 같다.
    const refsOf = () => context.references?.delivered ?? [];
    const noteReads = (step, version, names, readFiles) => {
      run.reference_use = [...(run.reference_use ?? []), { step, version, images: names.map(name => ({ name, delivered: true, read: readFiles === null ? "unknown" : readFiles.includes(name) ? "read" : "not_read" })) }];
    };
    const sourcesNow = () => claimSources({ documents: context.bundle.documents(), request, facts: productFacts(context), files: expertFiles() });
    // 제작 AI가 구조안이나 근거에 적은 작업 폴더 경로가 평가 요청문에 섞이지 않게 정본 이름으로 바꾼다.
    const withoutFilePaths = text => expertFiles().reduce((out, file) => out.replaceAll(file.name, file.source).replaceAll(path.posix.basename(file.name), file.source), text);
    // 핵심 메시지와 기능 근거는 제품 정본과 요청문에서만, 말투는 제품 말투 정본에서만 확인된 것으로 본다.
    const planSupports = () => { const all = sourcesNow(), by = supportedBy(planSources(all)), product = supportedBy(productSources(all)), voice = supportedBy(voiceSources(all)); return (basis, quote, id) => (id === "voice" ? voice : Object.hasOwn(COPY_ITEMS, id) ? product : by)(basis, quote); };
    const inProduct = quote => { const found = supportedBy(productSources(sourcesNow())); return quote.replace(/\s/g, "").length >= 4 && (found("request", quote) || found("source", quote)); };
    const storeMockup = (version, { html, proposal, claims, statement, dropped, absent }) => {
      let proposals = [], proposalNote = proposal ? null : "none";
      try { if (proposal) proposals = JSON.parse(proposal.toString("utf8")); } catch { proposalNote = "exceptions_unreadable"; }
      const saved = record.write(`versions/v${version}/index.html`, html);
      if (proposal) record.write(`versions/v${version}/exceptions.json`, proposal);
      const claimsFile = claims ? record.write(`versions/v${version}/claims.json`, claims) : null;
      // 제작 AI의 말은 검사 결과와 섞지 않는다. "확인했다"고 적혀 있어도 증거로 세지 않는다.
      const said = statement ? record.write(`versions/v${version}/statement.txt`, statement) : null;
      versions[version] = { html: saved, dropped, absent, proposals, claims: parseClaims(claims), claimsSha: claimsFile?.sha256 ?? null, composition: compositionOf(statement) };
      return { status: "PASS", detail: { out: [saved], exception_proposals: proposalNote ?? "received", producer_statement: said ? { ...said, status: "UNVERIFIED" } : null, composition_stated: versions[version].composition !== null, choice_reason_stated: choiceReason(statement) !== null, files_dropped: dropped, files_claimed_absent: absent } };
    };

    // 외부 지침 상한·선택 오류는 AI를 부르기 전 막힘(BLOCKED)으로 끝낸다. 다른 오류는 그대로 둔다.
    const haltOnExternal = fn => async args => {
      try { return await fn(args); } catch (error) { if (error instanceof ExternalError) return { status: "NOT_RUN", halt: "BLOCKED", reason: `${error.code}: ${error.message}` }; throw error; }
    };
    const ops = {
      async context() {
        try {
          if (early) throw early;
          readRequest(request);
          if (typeof model !== "string" || model === "") throw new BlockedError("model_missing", "모델을 정하지 않았습니다. --model 또는 OH_MY_AI_DESIGN_MODEL로 지정하세요.");
          // 평가 몫을 뺄 수 없는 총액이면 검수할 수 없는 시안에 돈을 쓰게 된다.
          if (limits.totalUsd < budgetFor(limits.produceUsd, limits.evaluateUsd)) throw new BlockedError("budget_without_evaluation", "총 상한(totalUsd)에서 제작 상한을 빼면 평가 상한만큼 남지 않습니다(호출이 상한을 조금 넘을 때의 여유 2% 포함). 검수할 수 없는 시안에 돈을 쓰지 않으려고 멈춥니다.");
          const reader = createSourceReader(config);
          context = collectContext({ config, reader, productId, screenId, request });
          const { colors } = context;
          run.context = context.bundle.provenance();
          run.request_type = context.requestType;
          run.ux_plan = context.uxPlan;
          run.copy = context.copy;
          run.blind_test = context.blind;
          run.omitted_sources = context.omitted;
          run.context_missing = context.missing;
          run.context_gaps = context.gaps;
          if (context.required.length > 0) run.required = context.required.map(({ id, state, kind, text }) => ({ id, state, kind, text_sha256: sha256(text) }));
          run.content_contract = contractRecord(context.content);
          run.data_check = { fields: context.data.fields.map(({ field, kind, optional, long }) => ({ field, kind, optional, long_sha256: sha256(long) })), state: context.screen.states[0], mode: context.product.modes[0], no_slot: context.data.noSlot, cases: context.data.cases, states: context.data.states, not_checked: context.data.notChecked };
          run.colors = { light: Object.keys(colors.light).length, dark: Object.keys(colors.dark).length, alpha: colors.alpha, unresolved: colors.unresolved };
          const { repo, ref = "HEAD" } = config.designSystem;
          const dir = path.join(scratch, "tool");
          tool = extractMeasureTool({ repo, sha: reader.pin(repo, ref), dir });
          await probeMeasure({ measure, tool, dir, timeoutMs: Math.max(1, measureMs()) });
          onContext(context.gaps, run.request_outputs); // AI를 부르기 전에 알린다.
          return { status: "PASS", detail: { measure_tool: { repo, sha: tool.sha, sha256: tool.sha256 } } };
        } catch (error) {
          if (!(error instanceof BlockedError)) throw error;
          run.blocked = { code: error.code, message: error.message, ...(error.details ?? {}) };
          return { status: "BLOCKED", reason: error.code };
        }
      },
      knowledge() {
        try {
          const { experience, expression, expert, added } = collectKnowledge({ config, context, request, externalRoot });
          run.context = context.bundle.provenance();
          run.experience = experience;
          run.expression_rules = expression;
          run.expert_rules = expert;
          noteExpertFiles();
          run.copy = context.copy;
          if (context.requiredRules) run.required_rules = context.requiredRules;
          if (context.screenPattern) run.screen_pattern = context.screenPattern;
          const { max, delivered, unavailable, held, skipped } = context.references;
          run.references = { max, delivered: delivered.map(({ name, sha256: digest, case: item, path: at, width, height, bytes }) => ({ name, sha256: digest, case: item, path: at, width, height, bytes: bytes.length })), unavailable, held, skipped };
          const { rows, ...lenses } = context.lenses;
          run.review_lenses = { ...lenses, count: rows.length, given_as_questions: rows.length > 0 };
          run.input = measureInput({ context, request, limit: limits.contextChars });
          return { status: "PASS", detail: { documents_added: added, chars: run.input.chars, experience: experience.status } };
        } catch (error) {
          if (!(error instanceof BlockedError)) throw error;
          run.blocked = { code: error.code, message: error.message, ...(error.details ?? {}) };
          if (error.detail) run.input = error.detail;
          return { status: "BLOCKED", reason: error.code };
        }
      },
      async produce({ version }) {
        const call = await callAi({
          step: "produce", version, prompt: producePrompt({ context, request, craft: craftFor("produce", version), external: externalFor("produce", version, false), references: referenceNote(refsOf().map(item => item.name)) }),
          files: refsOf().map(item => [item.name, item.bytes]), expert: expertFiles(), allowedTools: ["Read", "Write", "Edit"], maxUsd: limits.produceUsd, reserveUsd: limits.evaluateUsd,
          accept: (result, dir) => {
            const images = refsOf().map(item => item.name), given = [...images, ...expertFiles().map(file => file.name)];
            noteReads("produce", version, images, result.readFiles);
            return context.uxPlan.required ? acceptPlanned(dir, result, given, planSupports(), context.copy) : acceptMockup(dir, result.output, given);
          },
        });
        if (call.status !== "OK") return aiFailure(call, { hasMockup: false });
        if (!call.value.planned) return storeMockup(version, call.value);
        const { bytes, order } = call.value.planned, file = record.write(`versions/v${version}/${PLAN_FILE}`, bytes);
        // 구조안은 이 한 번만 정한다. 수정 판에도 같은 것을 주고 같은 것과 대조한다.
        plan = { ...call.value.planned.plan, sha256: file.sha256 };
        const detail = { plan: planRecord(plan, file, order) };
        if (plan.decision === "owner") return { status: "BLOCKED", halt: "BLOCKED", reason: "owner_decision_needed", detail };
        const stored = storeMockup(version, call.value);
        return { ...stored, detail: { ...stored.detail, ...detail } };
      },
      reviseBlocked: () => (budget.remainingUsd() < budgetFor(limits.reviseUsd, limits.evaluateUsd) ? "revision_budget_short" : null),
      async revise({ version, from, defects }) {
        const previous = versions[from];
        const goal = defects.some(isGoal);
        // 소개 화면은 평가 자료와 수정 자료의 한도를 따로 센다. 앞 판의 움직임에 필요한 기준은 여기서 수정 자료에만 넣는다.
        if (context.evaluation) {
          addLateMotionRules({ config, context, request, html: readRegular(record.path(`versions/v${from}/index.html`)).toString("utf8"), version, stage: "revise" });
          run.expert_rules = [...(context.expert ?? []), ...(context.expertLate ?? [])];
        }
        const { images, withoutImage } = pickDefectImages(previous.images, defects, MAX_REVISE_IMAGES);
        const call = await callAi({
          step: "revise", version, prompt: revisePrompt({ context, request, defects, images: images.map(image => image.file), plan, withoutImage, keep: previous.keep ?? [], craft: craftFor("revise", version, goal), external: context.external ? externalFor("revise", version, goal, readRegular(record.path(`versions/v${from}/index.html`)).toString("utf8")) : "", references: referenceNote(refsOf().map(item => item.name)) }),
          files: [["index.html", readRegular(record.path(`versions/v${from}/index.html`))], ...(previous.claimsSha ? [["claims.json", readRegular(record.path(`versions/v${from}/claims.json`))]] : []), ...images.map(image => [image.file, readRegular(image.path)]), ...refsOf().map(item => [item.name, item.bytes])], expert: expertFiles(),
          allowedTools: ["Read", "Write", "Edit"], maxUsd: limits.reviseUsd, reserveUsd: limits.evaluateUsd,
          accept: (result, dir) => { noteReads("revise", version, refsOf().map(item => item.name), result.readFiles); return acceptMockup(dir, result.output, [...images.map(image => image.file), ...refsOf().map(item => item.name), ...expertFiles().map(file => file.name)]); },
        });
        if (call.status !== "OK") return aiFailure(call, { hasMockup: true });
        const stored = storeMockup(version, call.value);
        versions[version].previousClaims = previous.claims;
        // 다시 볼 것은 평가가 찾아 고치라고 한 지적뿐이다. 측정 결함과 빠진 문구는 코드가 다시 확인하고, 사람이 정할 것은 그대로 이어진다.
        versions[version].recheck = defects.filter(defect => ["FAIL", "BELOW"].includes(defect.status) && !defect.check && !defect.carry && !defect.required && defect.id !== "claim").map(({ key, area, reason }) => ({ key, area, reason }));
        Object.assign(versions[version], { from: previous, recheckAdvice: previous.advice ?? [] });
        return { ...stored, detail: { ...stored.detail, images_given: images.map(image => image.file), image_limit: MAX_REVISE_IMAGES, states_without_image: withoutImage, keep_given: (previous.keep ?? []).map(item => item.view) }, unchanged: versions[version].html.sha256 === previous.html.sha256 && versions[version].claimsSha === previous.claimsSha };
      },
      async render({ version }) {
        const base = `render/v${version}`;
        const timeoutMs = measureMs();
        if (timeoutMs <= 0) return { status: "NOT_RUN", reason: "time_exhausted" };
        const views = buildViews(context);
        const file = record.path(`versions/v${version}/index.html`);
        record.write(`${base}.config.json`, JSON.stringify(buildMeasureConfig({ file, views, product: context.product }), null, 2));
        const outDir = record.path(base);
        fs.mkdirSync(outDir, { mode: 0o700 });
        const done = await measure({ script: tool.script, configPath: record.path(`${base}.config.json`), outDir, timeoutMs });
        for (const name of fs.readdirSync(outDir).sort()) if (fs.lstatSync(path.join(outDir, name)).isFile()) record.track(`${base}/${name}`);
        const detail = { in: [versions[version].html.sha256], tool: { name: "measure-screen", sha: tool.sha, sha256: tool.sha256, exit: done.exitCode, timed_out: Boolean(done.timedOut) } };
        if (done.timedOut) return { status: "NOT_RUN", reason: "measure_timeout", detail };
        const measured = readMeasurement({ dir: outDir, configPath: record.path(`${base}.config.json`), htmlSha256: versions[version].html.sha256, toolSha256: tool.sha256 });
        if (measured.problems.length > 0) return { status: "NOT_RUN", reason: `measure_result_invalid:${measured.problems.slice(0, 5).join(",")}`, detail };
        const images = views.map(view => {
          const shot = measured.result.views.find(item => item.id === view.id);
          return { file: `${view.id}.png`, path: path.join(outDir, shot.screenshot), sha256: shot.screenshotSha256, width: view.width, textScale: view.textScale, hash: view.hash };
        });
        Object.assign(versions[version], { measured, exitCode: done.exitCode, images });
        return { status: "PASS", detail: { ...detail, views: views.map(view => view.id), out: images.map(image => image.sha256) } };
      },
      checks({ version }) {
        const { measured, exitCode, proposals } = versions[version];
        const { defects, notices, notRun, required, limits = [] } = judgeMeasurement({ ...measured, exitCode });
        // 못 잰 링크·제목은 완료를 막지 않고 남은 한계로 남긴다(내용 결정과 같은 방식).
        const limitDefects = limits.map(reason => ({ id: "content", status: "UNKNOWN", area: "확인하지 못한 필수 링크·제목", reason, evidence: [], key: `contract-limit|${limitKey(reason)}`, fixable: false, carry: false }));
        // 한계는 매 판의 측정으로 다시 정한다. 앞 판의 한계를 이어 붙이면 다시 잰 결과가 가려진다.
        if (notRun.length > 0) return { status: "NOT_RUN", reason: `required_check_not_run:${notRun.slice(0, 5).join(",")}`, detail: { not_run: notRun } };
        const exceptions = matchExceptions(proposals, defects);
        const { defects: claimDefects, ...claims } = judgeClaims({
          claims: versions[version].claims, previous: versions[version].previousClaims,
          sources: sourcesNow(), screens: Object.values(required.screens).map(screen => screen.text),
        });
        const all = [...defects, ...claimDefects, ...deliverableDefects(versions[version]), ...requestDefects(run.request_outputs), ...contentDefects(context.content), ...limitDefects];
        Object.assign(versions[version], { defects: all, notices, exceptions, required, claimNotices: claims.notices });
        return {
          status: all.length > 0 ? "FAIL" : "PASS", reason: defects.length > 0 ? "machine_defects_found" : claimDefects.length > 0 ? "claim_defects_found" : all.length > 0 && all.every(item => item.id === "content") ? "content_decision_needed" : all.length > 0 ? "deliverable_defects_found" : null, defects: all,
          detail: { defects_sha256: defectsDigest(defects), defect_count: defects.length, notice_count: notices.length, unmeasured: unmeasured(notices), exceptions_proposed: exceptions.matched.map(({ id, check, view, selector }) => ({ id, check, view, selector })), exceptions_ignored: exceptions.ignored,
            // 알림의 질문에는 제작 AI가 옮긴 자료 문장이 들어갈 수 있어 종류만 남긴다.
            claims: { ...claims, notices: claims.notices.map(({ id, code }) => ({ id, code })) },
            ...(required.expected > 0 ? { required_not_found: required.missing.map(({ id, kind, states, views }) => ({ id, kind, states, views })) } : {}),
            // 링크·제목 검사가 있을 때만 남는 한계. 도구가 보는 것만 본다.
            ...(context.contractItems?.some(item => item.href !== undefined) ? { contract_link_limit: "도구가 못 보는 링크가 있을 수 있음" } : {}),
            ...(context.contractItems?.length > 0 ? { contract_visible_only: "도구가 보이는 링크만 본다. 카드 전체 링크·스크립트 이동 링크·iframe·shadow DOM은 못 볼 수 있어 '없음'으로 결함을 만들지 않는다." } : {}) },
        };
      },
      async evaluate({ version }) {
        const { images, defects, notices, exceptions, required, claimNotices } = versions[version];
        const withRequired = context.required.length > 0, asked = context.gaps.filter(gap => !gap.registered && gap.needed !== false), recheck = versions[version].recheck ?? [];
        const meanings = askedMeanings(context.content), classes = Object.fromEntries(context.required.map(item => [item.id, item.class])), before = versions[version].from;
        const names = images.map(image => image.file), earlier = [];
        // 바이트가 같은 화면은 나빠질 수 없으므로 달라진 화면만 짝지어 준다.
        const pairs = !before ? [] : images.flatMap(image => { const old = before.images.find(item => item.file === image.file && item.sha256 !== image.sha256); return old ? [{ view: image.file.replace(/\.png$/, ""), old }] : []; });
        const compareViews = pairs.map(pair => pair.view), beforeFiles = compareViews.map(beforeName), fixIds = recheck.map((_, index) => fixId(index)), askKeep = !before;
      const htmlText = () => { try { return readRegular(record.path(`versions/v${version}/index.html`)).toString("utf8"); } catch { return null; } };
      if (context.evaluation) {
        run.evaluation_rules = addEvaluationRules({ config, context, request, html: htmlText(), version });
        run.evaluation_input = { chars: evaluationChars({ context, request }), limit: limits.contextChars };
      } else addLateMotionRules({ config, context, request, html: htmlText(), version });
      run.expert_rules = [...(context.expert ?? []), ...(context.expertLate ?? [])];
      const lateMotion = () => motionFacts(htmlText());
        const call = await callAi({
          step: "evaluate", version, prompt: withoutFilePaths(evaluatePrompt({ context, request, images, motion: lateMotion(),  defects, notices, exceptions: exceptions.matched, missing: required.missing, claimNotices, gaps: asked, lenses: context.lenses.rows, recheck, advice: versions[version].recheckAdvice, meanings, changes: before ? textChanges(before.required.screens, required.screens) : [], before: pairs.map(({ view }) => ({ view, file: beforeName(view) })), keep: before?.keep, askKeep, words: run.request_words, plan })),
          files: [...images.map(image => [image.file, readRegular(image.path)]), ...pairs.map(({ view, old }) => [beforeName(view), readRegular(old.path)])], allowedTools: ["Read"], schema: askedSchema({ words: run.request_words, gaps: asked.map(gap => gap.kind), missing: withRequired ? required.missing.map(item => item.id) : null, meanings: meanings.map(item => item.id), before: [...compareViews, ...fixIds], withKeep: askKeep, withPlan: plan !== null, copy: copyIds(context.copy) }), maxUsd: limits.evaluateUsd,
          accept: (result, _, attempt) => {
            if (attempt === 1) earlier.push(...separateAnswers(result.output, run.request_words));
            return acceptEvaluation(result.output, { images: names, exceptions: exceptions.matched, readFiles: result.readFiles, required: withRequired ? required : null, request, claimNotices, gaps: asked, notices, words: run.request_words, foundOutputs: run.request_outputs, meanings, classes, meant: context.content.states.map(item => item.state), screens: required.screens, before: compareViews, recheck, askKeep, withPlan: plan !== null, copy: copyIds(context.copy), inProduct, html: htmlText() ?? "", earlier: attempt === 1 ? [] : earlier });
          },
        });
        if (call.status !== "OK") return aiFailure(call, { hasMockup: true });
        const { adopted, defects: found, output, readFiles, judged, claimAnswers, contextAnswers, noticeAnswers, outputAnswers, contentAnswers, compared, fixes, planned, copied, keep } = call.value;
        // 앞선 판에서 지켜졌는데 이번 판에서 아니면 회귀다. 원문을 찾는 항목도 함께 본다.
        const kept = { ...Object.fromEntries([...new Set(context.required.map(item => `required|${item.id}`))].map(key => [key, !found.some(item => item.key === key || item.key === key.replace("required|", "decision|"))])), ...Object.fromEntries(contentAnswers.map(item => [`content|${item.id}`, item.verified])) };
        const regressions = before ? Object.keys(kept).filter(key => before.kept?.[key] && !kept[key]) : [];
        const worse = found.filter(item => regressions.includes(item.key.replace("decision|", "required|")));
        for (const item of worse) item.reason = `수정 전에는 지켜졌으나 수정 뒤 나빠짐(회귀). ${item.reason}`;
        Object.assign(versions[version], { kept, keep, advice: output.issues.filter(issue => issue.severity === "should").map(({ area, fix }) => ({ area, fix })) });
        const doubts = contextDoubts(context.gaps, contextAnswers);
        const saved = record.write(`evaluation/v${version}.json`, `${JSON.stringify(output, null, 2)}\n`);
        return {
          status: found.length > 0 ? "FAIL" : "PASS", reason: found.length > 0 ? "evaluation_defects_found" : null, adopted, regressed: worse.some(item => item.status === "FAIL"), fixes: fixes.map(({ key, verdict }) => ({ key, verdict })), worse: compared.filter(item => item.verdict === "worse").map(item => item.id),
          // 등록했는데 빈 자료, 이번 요청에 필요 없다고 확인되지 않은 자료는 남는다. 시안을 고쳐서 풀리지 않으므로 이것만으로 수정하지 않는다.
          defects: [...found, ...doubts.map(({ kind, reason }) => ({ id: "context", status: "NOTICE", area: "제품 자료", reason, evidence: [], key: `context|${kind}`, fixable: false }))],
          detail: { in: images.map(image => image.sha256), out: [saved], recheck_count: recheck.length, recheck_advice_count: versions[version].recheckAdvice?.length ?? 0, regressions,
            ...(meanings.length > 0 ? { content_answers: contentAnswers.map(({ id, verdict, verified, quote }) => ({ id, verdict, verified, quote_sha256: sha256(quote) })) } : {}), ...(planned ? { plan_sha256: plan.sha256, ...planned } : {}), ...(copied ? { copy_answers: copied } : {}), producer_text_withheld: ["선택 이유", planned ? "마지막 설명의 구성" : "구성", "예외 이유", "파일 이름", "그 밖의 설명"], images_read: readFiles.filter(file => !beforeFiles.includes(file)), ...(pairs.length > 0 ? { compared_views: compared.map(({ id, verdict }) => ({ id, verdict, before_sha256: pairs.find(pair => pair.view === id).old.sha256 })), before_images_read: readFiles.filter(file => beforeFiles.includes(file)) } : {}), ...(fixes.length > 0 ? { fix_answers: fixes.map(({ id, key, verdict }) => ({ id, key, verdict })) } : {}), ...(askKeep ? { keep_views: keep.map(item => item.view) } : {}), documents_omitted: evaluationDocuments(context).omitted.map(doc => doc.label),
            // 이미지를 열었다는 기록, 빠진 항목의 판정, 디자인 판정(gates)은 서로를 대신하지 않는다. 요청문 인용은 원문 대신 해시만 남긴다.
            ...(withRequired ? { required_judgement: judged.map(({ id, kind, states, verdict, verified, quote }) => ({ id, kind, states, verdict, verified, ...(verdict === "rephrased" ? { quote } : verdict === "requested" ? { quote_sha256: sha256(quote) } : {}) })) } : {}),
            output_answers: outputAnswers.map(({ quote, ...item }) => ({ ...item, quote_sha256: sha256(quote) })),
            claim_answers: claimAnswers, notice_answers: noticeAnswers.map(({ check, view, verdict }) => ({ check, view, verdict })),
            ...(asked.length > 0 ? { context_answers: contextAnswers.map(({ quote, ...item }) => ({ ...item, quote_sha256: sha256(quote) })) } : {}),
            notice_issues: output.notices.filter(notice => notice.verdict === "issue"), gates: Object.fromEntries(output.gates.map(gate => [gate.id, gate.status])), should_count: output.issues.filter(issue => issue.severity === "should").length, exceptions_adopted: adopted },
        };
      },
      deliver({ version }) {
        // 검사한 뒤 파일이 바뀌었으면 검사 결과를 쓰지 않는다.
        const { delivered, reasons: missing } = checkDeliverables(record.dir, run, version);
        const reasons = [...checkFiles(record.dir, run), ...missing];
        if (reasons.length > 0) return { status: "FAIL", reason: `evidence_changed:${reasons.slice(0, 5).join(",")}` };
        return { status: "PASS", detail: { out: [versions[version].html], delivered } };
      },
      guard() {
        const after = repos.length > 0 && before.length > 0 ? snapshotRepos(repos) : [];
        run.product_repos = before.map((item, index) => ({ ...item, unchanged: JSON.stringify(item) === JSON.stringify(after[index]) }));
        const changed = run.product_repos.filter(item => !item.unchanged).map(item => path.basename(item.repo));
        return changed.length > 0 ? { ok: false, reason: `product_repo_changed:${changed.join(",")}` } : { ok: true };
      },
    };
    ops.produce = haltOnExternal(ops.produce);
    ops.revise = haltOnExternal(ops.revise);

    const save = state => {
      Object.assign(run, {
        steps: state.steps, final_version: state.finalVersion, revisions: state.revisions, revision_note: state.revisionNote, ...(state.revisionStop ? { revision_stop: state.revisionStop } : {}), ...(state.selection ? { selection: state.selection } : {}),
        open_defects: state.openDefects, halt: state.halt, result: state.result, cost_usd: budget?.spentUsd ?? 0,
        cost_has_estimate: run.ai_calls.some(call => call.cost_usd === null && !["NOT_RUN"].includes(call.status)),
      });
      record.save();
      onProgress(state.steps.at(-1));
    };
    await runWorkflow({ ops, save, deliverables: run.deliverables });
    record.seal();
    return { runDir: record.dir, run };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    activeScratch.delete(scratch);
  }
}
