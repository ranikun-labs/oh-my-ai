#!/usr/bin/env node
// 디자인 시안 1건을 정해진 순서로 만들고 검사한다. 제품 저장소는 읽기만 한다.
import fs from "node:fs";
import path from "node:path";
import { createClaudeCliAdapter } from "./adapters/claude-cli.mjs";
import { parseClaims } from "./claims.mjs";
import { CLASS_LABEL } from "./content.mjs";
import { BlockedError, contextCleared } from "./context.mjs";
import { noOtherOutputs } from "./deliverables.mjs";
import { HUMAN_EXPERT, previewContext, removeActiveScratch, runDesign } from "./design-steps.mjs";
import { runKind, verifyRun } from "./evidence.mjs";
import { killActiveProcesses } from "./process.mjs";
import { COPY } from "./copy.mjs";
import { PLAN_FILE, PLAN_ITEMS, itemLabel, QUALITY, readPlan } from "./plan.mjs";
import { PRODUCT_APPLICATION } from "./prompts.mjs";
import { STOPPED_NOTE } from "./workflow.mjs";
import { choiceLine, keptLine, openLine } from "./human.mjs";

const USAGE = `사용법
  node scripts/design-agent/cli.mjs run --product <id> --screen <id> --request-file <파일> --config <비공개 설정> [--model <모델>] [--effort <강도>] [--out <저장 위치>] [--deliver <파일,...>] [--json]
  node scripts/design-agent/cli.mjs context --product <id> --screen <id> --config <비공개 설정> [--request-file <파일>] [--json]   (AI를 부르지 않고 자료만 확인)
  node scripts/design-agent/cli.mjs verify <실행 폴더> [--json]
  node scripts/design-agent/cli.mjs status <실행 폴더> [--json]
모델은 --model 또는 OH_MY_AI_DESIGN_MODEL, 강도는 --effort 또는 OH_MY_AI_DESIGN_EFFORT로 정한다.
종료 코드: 0 완료, 3 완료(남은 결함 있음), 4 미검수(시험용·평가만 한 실행, 종류 불명 실행 포함), 5 멈춤(조건이 없거나 Owner 결정이 필요함), 1 실패·기록 무효, 2 사용법 오류
저장소 위치가 설정과 다르면 OH_MY_AI_DESIGN_REPOS_ROOT에 저장소들이 있는 폴더의 절대 경로를 적는다(폴더 이름은 설정과 같아야 한다).
--deliver에는 꼭 받아야 하는 파일을 적는다. 적지 않으면 index.html 하나다. 만들 수 없는 파일(아이콘, PNG, 독립 SVG, 3D 등)이 있으면 AI를 부르기 전에 멈춘다.
요청 글이 화면이 아닌 결과물도 바라는 것으로 읽히거나 AI가 다른 파일을 냈으면 완료가 아니라 "한계 있음"으로 끝난다.
요청 글에 "요청 유형: 문구 수정", "새 화면", "재설계", "부분 수정"(copy, new, redesign, partial) 가운데 하나를 한 줄로 적는다. 적지 않으면 재설계로 보고 자료를 넓게 넣는다(설정의 화면 항목 requestType: partial·redesign이 있으면 그 범위).
문구 규칙과 콘텐츠 평가는 요청 글에 문구 수정, 새 화면, 재설계라고 적었을 때만 넣는다. 요청 내용이나 설정의 requestType으로 짐작하지 않는다. 문구 수정의 나머지 자료 범위는 부분 수정과 같다.
재설계는 HTML보다 먼저 짧은 구조안(plan.json)을 받는다. 부분 수정과 색·문구만 바꾸는 요청에는 받지 않는다. 정하지 않으면 만들 수 없는 제품 결정이 있으면 시안 없이 질문만 남기고 멈춘다.
설정 칸(선택): 화면 blindTest(미노출 시험), 자료 answersFor(그 화면의 답이 담긴 자료), 절차·전략 자료 useFor(쓰는 요청 유형), 화면 stateMeanings(상태의 뜻과 다음 행동), 문구 class(exact·meaning·flexible·decision. 법적·보안 문구는 exact로 적는다. 분류가 없으면 제품 결정 필요로 남을 수 있다), 제품 commonNotices(화면 공통 안내), 화면 commonOmitted(뺀 이유), 화면 dataFields(긴 값·빈 값을 넣어 볼 데이터 칸: field·kind·long·optional·states(칸이 보이는 상태)·source. 실제 고객 값은 쓰지 않는다), 제품 voice(제품 말투·용어 정본. 없으면 말투는 후보안), 화면 surface(task 또는 intro. intro면 문구 규칙을 넣을 때 소개 문구 절차도 후보로 넣음), 화면 caseNames(사례 색인의 "나온 화면"에 적힌 다른 이름).
1차 범위: 기존 화면의 완성 HTML 시안(STANDARD)만. QUICK·DEEP·분류·재개·승인 대기는 지원하지 않는다.`;
const EXIT = { DELIVERED: 0, DELIVERED_WITH_LIMITS: 3, INCOMPLETE: 4, BLOCKED: 5, FAILED: 1, INVALIDATED: 1 };
const LABEL = {
  DELIVERED: "제작·검사 완료, 시각 품질 사람 확인 전: 필수 단계와 자동 검사를 통과한 시안입니다. 시각 품질은 사람이 보지 않았습니다.",
  DELIVERED_WITH_LIMITS: "한계 있음, 시각 품질 사람 확인 전: 남은 결함이나 빠진 제품 자료가 있는 시안입니다. 완료나 검수 통과가 아닙니다.",
  INCOMPLETE: "미검수: 필수 단계가 끝나지 않았습니다. 시안이 있어도 검수된 결과가 아닙니다.",
  BLOCKED: "멈춤: 필요한 조건이 없어 진행하지 않았습니다.",
  FAILED: "실패: 이 실행의 결과를 쓰지 마세요.",
  INVALIDATED: "기록 무효: 파일이나 기록이 바뀌어 미검수로 봅니다.",
};
class UsageError extends Error {}

const FLAGS = { run: ["product", "screen", "request-file", "config", "model", "effort", "out", "tier", "deliver"], context: ["product", "screen", "request-file", "config"], verify: [], status: [] };

function parse(argv) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(FLAGS, command ?? "")) throw new UsageError(command ? `모르는 명령: ${command}` : "명령이 없습니다.");
  const options = { command, json: false, paths: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const item = rest[i];
    if (item === "--json") options.json = true;
    else if (item.startsWith("--")) {
      const name = item.slice(2);
      if (["resume", "approve", "classify", "runtime"].includes(name)) throw new UsageError(`--${name}은(는) 1차에서 지원하지 않습니다.`);
      if (!FLAGS[command].includes(name)) throw new UsageError(`모르는 옵션: ${item}`);
      if (rest[i + 1] === undefined || rest[i + 1].startsWith("--")) throw new UsageError(`${item} 값이 없습니다.`);
      if (options[name] !== undefined) throw new UsageError(`${item}을(를) 두 번 적었습니다.`);
      options[name] = rest[i += 1];
    } else options.paths.push(item);
  }
  if (options.tier !== undefined && options.tier !== "STANDARD") throw new UsageError(`${options.tier}은(는) 지원하지 않습니다. 1차는 STANDARD만 됩니다.`);
  const needed = { run: ["product", "screen", "request-file"], context: ["product", "screen"] }[command] ?? [];
  for (const name of needed) if (!options[name]) throw new UsageError(`--${name}이(가) 필요합니다.`);
  if (options.paths.length !== (["verify", "status"].includes(command) ? 1 : 0)) throw new UsageError("실행 폴더 인자가 맞지 않습니다.");
  return options;
}

const readRequestFile = file => {
  try { return fs.readFileSync(file, "utf8"); } catch { throw new UsageError(`요청 파일을 읽을 수 없습니다: ${file}`); }
};

/**
 * 넣으려 했지만 빠진 디자인 규칙(NOT_RUN)을 앞쪽 한 줄로 모은다. 해당 없음(SKIPPED)과 의도한 제외는 세지 않는다.
 * 같은 규칙이 앞뒤 기록에 둘 있으면 뒤 기록 하나만 센다. 배열이 아닌 기록은 아무것도 세지 않는다.
 */
function missedRulesLine(record, head = "전달 못한 디자인 규칙", tail = "이 규칙 없이 만든 결과임") {
  const latest = new Map();
  for (const rules of [record?.expression_rules, record?.required_rules, record?.expert_rules]) {
    if (!Array.isArray(rules)) continue;
    // 수정 자료에 못 넣은 것은 제작 때의 기록과 따로 센다. 한쪽에 넣었다고 다른 쪽의 빠짐을 가리지 않는다.
    for (const rule of rules) if (rule !== null && typeof rule === "object" && !Array.isArray(rule)) latest.set(typeof rule.id === "string" ? `${rule.stage === "revise" ? "revise|" : ""}${rule.id}` : Symbol(), rule);
  }
  const missed = [...latest.values()].filter(rule => rule.status === "NOT_RUN");
  const label = rule => `${rule.stage === "revise" ? "수정 단계 " : ""}${typeof rule.label === "string" ? rule.label : String(rule.id ?? "이름 없음")}`, why = rule => (typeof rule.reason === "string" && rule.reason !== "" ? rule.reason : "이유 없음");
  // tail이 빈 문자열이면 "이 규칙 없이 만든 결과임"을 붙이지 않는다(시안이 없거나 기록이 무효인 실행).
  return missed.length > 0 ? [`${head} ${missed.length}개: ${missed.map(rule => `${label(rule)}(${why(rule)})`).join(", ")}.${tail ? ` ${tail}` : ""}`] : [];
}

/**
 * 받은 사람이 규칙 준수, 디자인 품질, 제품 자료를 서로 대신해 읽지 않게 세 줄로 나눈다.
 * 상태와 완료 조건은 바꾸지 않는다. 평가가 끝나지 않았거나 기록이 무효인 실행은 "평가하지 못함"이다.
 */
function verdictLines({ status, run, runDir }) {
  if (!run) return [];
  const steps = Array.isArray(run.steps) ? run.steps : [], open = Array.isArray(run.open_defects) ? run.open_defects : [];
  const of = id => steps.find(step => step.id === id && step.version === run.final_version);
  const done = of("evaluate"), unusable = { INVALIDATED: "기록이 무효임", FAILED: "실패한 실행임" }[status];
  // "멈추기 전"은 파이프라인이 실제로 멈춘 경우만 붙인다. 시험용 실행의 검증 상태 변경에는 붙이지 않는다.
  const evaluated = !unusable && ["PASS", "FAIL"].includes(done?.status) && done.gates !== undefined, partial = run.result === "INCOMPLETE" ? `(멈추기 전 ${run.final_version}판까지의 결과)` : "";
  return [
    `규칙 준수: ${evaluated ? `${ruleCounts(open, of, version => steps.find(step => step.id === "evaluate" && step.version === version))}${partial}` : `평가하지 못함${unusable ? `(${unusable})` : of("checks")?.defect_count > 0 ? `. 자동 측정에서 찾은 결함 ${of("checks").defect_count}건` : ""}`}`,
    `디자인 품질: 합격 여부는 판정하지 않음. ${evaluated ? `${adviceSummary(run, runDir)}${partial}` : `평가하지 못함${unusable ? `(${unusable})` : ""}`}`,
    `제품 자료: ${unusable ? `확인하지 못함(${unusable})` : gapSummary(run, evaluated ? done.context_answers : undefined, runDir)}`,
    ...missedRulesLine(run, undefined, run.final_version && !["INVALIDATED", "FAILED"].includes(status) ? undefined : ""),
    ...missedRulesLine({ expert_rules: run.evaluation_rules }, "평가 기준 빠짐", "이 기준 없이 평가함"),
    ...fileUseLines(run),
    ...contentLines(run, of, { unusable, evaluated, partial }),
  ];
}

const COMMON = { omitted: "일부러 뺌", undeclared: "확인 안 됨(등록한 파일에 있는 것으로 보이나 설정에 없음. commonNotices에 적거나 commonOmitted에 뺀 이유를 적음)", unknown: "확인 안 됨(자료에서 찾지 못함)" };
const contractLine = ({ items, common }) => `콘텐츠 계약: ${["exact", "meaning", "flexible", "decision", null].map(name => `${CLASS_LABEL[name]} ${items.filter(item => item.class === name).length}개`).join(", ")}. 화면 공통 안내: ${common.status === "contract" ? `계약에 적은 ${items.filter(item => item.origin === "common").length}개만 확인. 적지 않은 안내가 있는지는 모름` : COMMON[common.status]}${common.omitted.length > 0 ? `, 뺀 이유 ${common.omitted.map(item => `${item.id === "*" ? "전부" : item.id}: ${item.reason}`).join(" / ")}` : ""}`;
/** 코드가 잰 것, 평가 AI가 뜻을 본 것, 시각 품질은 서로를 대신하지 않는다. 계약을 기록하지 않던 이전 실행에는 나오지 않는다. */
function contentLines(run, of, { unusable, evaluated, partial }) {
  if (!run.content_contract) return [];
  const checks = of("checks"), answers = of("evaluate")?.content_answers ?? [], measured = !unusable && ["PASS", "FAIL"].includes(checks?.status), open = run.open_defects ?? [];
  const asked = new Set((run.required ?? []).map(item => item.id)).size, count = verdict => answers.filter(item => item.verdict === verdict && (verdict !== "kept" || item.verified)).length, decisions = open.filter(item => item.key?.startsWith("decision|")).length;
  const sure = count("kept") + count("changed") + count("missing");
  return [
    `자동 검사: ${measured ? `결함 ${checks.defect_count}건, 필수 문구·조작 ${asked}개 중 원문 그대로 ${asked - (checks.required_not_found ?? []).length}개${partial}. 뜻이 맞는지와 시각 품질은 보지 않음` : "확인하지 못함"}`,
    `의미 판단: ${evaluated ? `${answers.length > 0 ? `유지 ${count("kept")}개, 바뀜 ${count("changed")}개, 빠짐 ${count("missing")}개, 확인하지 못함 ${answers.length - sure}개(평가 AI 판단)` : "뜻을 물은 항목 없음"}${decisions > 0 ? `, 제품 결정 필요 ${decisions}건` : ""}${of("evaluate").regressions?.length > 0 ? `, 수정으로 나빠진 것 ${of("evaluate").regressions.length}건` : ""}${partial}` : "평가하지 못함"}`,
    contractLine(run.content_contract),
  ];
}

/** 나쁜 값을 넣어 본 범위. 데이터 칸을 적지 않은 설정과 이전 실행에는 나오지 않는다. */
function dataLines(run) {
  const data = run.data_check;
  if (!data || data.fields.length + data.no_slot.length === 0) return [];
  const open = (run.open_defects ?? []).filter(item => /^m(375|320)-data-/.test(item.view ?? "")), unseen = open.filter(item => item.check === "data-no-slot"), found = open.length - unseen.length;
  return [`나쁜 값 확인(${data.state} 상태, 폭 375 보통 글자, 폭 320 글자 두 배, ${data.mode === "light" ? "밝은" : data.mode === "dark" ? "어두운" : data.mode} 모드만): 긴 값 ${data.fields.length}칸, 빈 값 ${data.fields.filter(item => item.optional).length}칸, 남은 결함 ${found}건${data.states.length > 0 ? `. 같은 측정에서 본 상태: ${data.states.map(item => `${item.label} ${item.state}`).join(", ")}` : ""}`,
    ...(data.no_slot.length > 0 ? [`이 상태에 칸이 없어 확인 안 함: ${data.no_slot.join(", ")}`] : []), ...unseen.map(item => `이 상태에 칸이 없거나 값이 들어가지 않아 확인 안 함: ${item.selector === "long" ? "긴 값" : "빈 값"}`),
    ...(data.not_checked.length > 0 ? [`계약에 없어 확인 안 함: ${data.not_checked.join(", ")}`] : [])];
}

/** 외부 전문 지침을 켠 실행만 한 줄씩 보여 준다. 넣은 것, 상한 때문에 뺀 것, 형식 판별을 적는다. */
function externalLines(run) {
  return (run.external?.prompts ?? []).map(item => `외부 지침(${item.step}): 넣음 ${item.delivered.map(part => part.id).join(", ") || "없음"}${item.dropped.length > 0 ? `, 상한으로 뺌 ${item.dropped.map(part => part.id).join(", ")}` : ""}, 폼 ${item.form === "unknown" ? "확인 안 함" : item.form ? "있음" : "없음"}${item.form_conflict ? "(설정과 화면이 다름)" : ""}. 읽음·활용은 확인하지 않음`);
}

/** 수정 AI가 못 본 상태와 수정 전후 비교. 기록하지 않던 이전 실행에는 나오지 않는다. */
function revisionLines(run) {
  const unseen = run.steps.filter(step => step.id === "revise" && step.states_without_image?.length > 0), compared = run.steps.findLast(step => step.id === "evaluate" && step.compared_views);
  const count = (...verdicts) => compared.compared_views.filter(item => verdicts.includes(item.verdict)).length;
  return [
    ...unseen.map(step => `수정 AI가 그림을 받지 못한 결함 상태: ${step.states_without_image.join(", ")}(그림은 최대 ${step.image_limit}장)`),
    ...(compared ? [`수정 전후 그림 비교(${compared.version}판, 평가 AI 판단): 달라진 화면 ${compared.compared_views.length}개 중 새로 나빠짐 ${count("worse")}개, 확인하지 못함 ${count("unknown", "unanswered")}개`] : []),
    ...run.steps.filter(step => step.id === "evaluate" && step.fix_answers).map(step => { const of = (...verdicts) => step.fix_answers.filter(item => verdicts.includes(item.verdict)).length; return `고칠 항목 ${step.fix_answers.length}개(${step.version}판, 평가 AI 판단): 해결 ${of("fixed")}개, 일부 ${of("partial")}개, 미해결 ${of("unfixed")}개, 확인하지 못함 ${of("unknown", "unanswered")}개`; }),
    ...(run.selection ? [`고른 판: ${run.final_version}판. ${choiceLine(run.selection)}`] : []),
  ];
}

/** 통과와 불합격은 평가 AI의 답이다. 불합격이 "확인함"으로만 보이지 않게 따로 센다. 모름, 답 없음, 확인하지 못한 인용은 결함과 나눠 센다. 제품 자료는 자기 줄에서 말한다. */
function ruleCounts(open, of, evaluationOf) {
  const evaluate = of("evaluate"), gates = Object.values(evaluate.gates), saidIn = step => Object.fromEntries(!step ? [] : [
    ...(step.output_answers ?? []).map(item => [`deliverable|answer|${item.id}`, item.verdict === "separate"]),
    ...(step.notice_answers ?? []).map(item => [`notice|${item.check}|${item.view}`, item.verdict === "issue"]), ...(step.claim_answers ?? []).map(item => [`notice|claim|${item.id}`, item.verdict === "issue"]),
  ]);
  // 앞선 판에서 이어받은 결함은 이번 판이 아니라 그 결함을 적은 판의 답으로 나눈다.
  const said = saidIn(evaluate), rows = open.filter(item => !["context", "visual", "copy-quality"].includes(item.id)), unsure = item => item.status === "UNKNOWN" || item.unsure === true || (item.from_version ? saidIn(evaluationOf(item.from_version)) : said)[item.key] === false;
  const count = test => rows.filter(test).length, human = item => !unsure(item) && item.carry === true && item.fixable === false;
  const seen = (of("checks")?.unmeasured ?? []).filter(row => evaluate.notice_answers?.some(item => item.check === row.check && item.view === row.view && item.verdict === "ok")).length;
  return [`필수 항목 ${gates.length}개 중 통과 ${gates.filter(gate => gate === "PASS").length}개, 불합격 ${gates.filter(gate => gate === "FAIL").length}개(평가 AI 판단), 화면 ${of("render")?.views?.length ?? 0}개 자동 측정. 고칠 결함 ${count(item => !unsure(item) && !human(item))}건`,
    ...(count(human) > 0 ? [`사람이 정할 것 ${count(human)}건`] : []), ...(count(unsure) > 0 ? [`확인하지 못한 항목 ${count(unsure)}건`] : []), ...(seen > 0 ? [`도구가 재지 못해 AI가 이미지로만 본 것 ${seen}건`] : [])].join(", ");
}

/** 평가 파일의 권고. 읽지 못하면 null이다. 0건으로 보이면 권고가 없다는 뜻이 된다. */
function readAdvice(run, runDir) {
  try { return JSON.parse(fs.readFileSync(path.join(runDir, `evaluation/v${run.final_version}.json`), "utf8")).issues.filter(item => item.severity === "should"); } catch { return null; }
}

function adviceSummary(run, runDir) {
  const advice = readAdvice(run, runDir);
  if (advice === null) return "AI 권고를 읽지 못함";
  const areas = [...new Set(advice.map(item => item.area.replace(/\s+/g, " ").trim().slice(0, 40)))];
  return advice.length === 0 ? "AI 권고 0건(권고가 없어도 디자인이 좋다는 뜻은 아님)" : `AI 권고 ${advice.length}건(AI가 적은 관점·위치: ${areas.slice(0, 8).join(", ")}${areas.length > 8 ? ` 외 ${areas.length - 8}개` : ""})`;
}

/** 완료로 끝났어도 어떤 제품 자료 없이 만들었는지 항상 보여 준다. 영향은 평가 AI의 답이고, 요청문 인용까지 맞을 때만 "없음"이다. */
function gapSummary(run, answers, runDir) {
  if (!Array.isArray(run.context_gaps)) return "확인하지 못함(자료 확인 기록이 없음)";
  if (run.context_gaps.length === 0) return "빠진 자료 없음(자료가 충분한지는 판단하지 않음)";
  // 정하지 못한 판단은 요청 내용을 담을 수 있어 run.json에 복사하지 않고 평가 파일에서 읽는다.
  let undecided = [];
  try { undecided = JSON.parse(fs.readFileSync(path.join(runDir, `evaluation/v${run.final_version}.json`), "utf8")).context.filter(item => item.verdict === "affected"); } catch { /* 묻지 않았거나 파일이 바뀌었다 */ }
  const judgement = gap => { const said = undecided.find(item => item.id === gap.kind)?.reason.replace(/\s+/g, " ").trim().slice(0, 200); return answers?.some(item => item.id === gap.kind && item.verdict === "affected") ? `: ${said || "어떤 판단인지 적지 않음"}` : ""; };
  const effect = gap => gap.needed === false ? "부분 수정이라 묻지 않았고 한계로 세지 않음" : contextCleared(gap, answers) ? "평가 AI가 이번 요청에는 영향이 없다고 답함, 요청문 인용 확인"
    : run.open_defects?.find(item => item.key === `context|${gap.kind}`)?.reason.replace(gap.reason, "").replace(/^[.\s]+/, "") || (answers || gap.registered ? "이번 요청에 준 영향을 확인하지 못함" : "영향을 평가하지 못함");
  return `빠진 자료 ${run.context_gaps.length}개. ${run.context_gaps.map(gap => `${gap.reason} (${effect(gap)}${contextCleared(gap, answers) ? "" : judgement(gap)})`).join(", ")}`;
}

const TYPE = { redesign: "새 화면·재설계", partial: "부분 수정" }, TYPE_SOURCE = { request: "요청문에 적힘", request_unclear: "요청문의 값을 알 수 없어 넓은 쪽으로 봄", config: "설정에 적힘", default: "적지 않아 넓은 쪽으로 봄" };
const CASE_BASIS = { tag_match: "태그 일치", same_product_default: "같은 제품이 채택한 사례로 기본 제공" };
const LEFT_OUT = { blind_test: "미노출 시험", not_for_request_type: "이 요청 유형에 쓰지 않음", not_needed_for_partial: "부분 수정에는 넣지 않음" };
/** 요청 유형에 따라 무엇을 뺐는지 보여 준다. 이 기록이 없던 이전 실행에는 나오지 않는다. */
const typeName = type => (type.copy ? "문구 수정" : TYPE[type.value]);
const choiceLines = (type, omitted, blind) => (type ? [`요청 유형: ${typeName(type)}(${TYPE_SOURCE[type.source]})${blind ? ", 미노출 시험" : ""}`, ...(blind && !(omitted ?? []).some(item => item.reason === "blind_test") ? ["  주의: 답이 담겼다고 표시한 자료(answersFor)가 없어 뺀 것이 없음. 답이 가려졌는지 알 수 없음"] : []), ...(omitted ?? []).map(item => `  뺀 자료: ${item.label} ${item.chars}자(${LEFT_OUT[item.reason]})`)] : []);

/** 파일로 준 전문 지식을 실제로 열었는지. 단계마다 마지막 시도만 앞쪽에 적는다. 반영됐는지는 판정하지 않는다. 이 기록이 없던 실행에는 나오지 않는다. */
const READ_LABEL = { full: "전체 읽음", partial: "일부만 읽음", not_read: "읽지 않음", unknown: "알 수 없음" };
const lastFileUses = run => [...new Map((Array.isArray(run?.expert_file_use) ? run.expert_file_use : []).map(use => [`${use?.step}|${use?.version}`, use])).values()].filter(use => Array.isArray(use?.files));
const useName = use => `${use.step === "revise" ? "수정" : "제작"} ${use.version}판`;
const fileUseLines = run => lastFileUses(run).map(use => {
  const count = read => use.files.filter(file => file.read === read).length;
  return count("full") === use.files.length ? `전문 지식 파일(${useName(use)}): ${use.files.length}개 모두 원문 전체를 연 기록이 있음. 결과에 반영됐는지는 확인 안 함`
    : `전문 지식 미확인(${useName(use)}): 파일 ${use.files.length}개 중 ${Object.entries(READ_LABEL).map(([read, label]) => `${label} ${count(read)}개`).join(", ")}. 결과에 반영됐는지는 확인 안 함`;
});
const fileDetailLines = run => (Array.isArray(run?.expert_file_use) ? run.expert_file_use : []).filter(use => Array.isArray(use?.files)).map(use => `전문 지식 파일(${useName(use)} ${use.attempt}회차): ${use.files.map(file => `${file.name} ${READ_LABEL[file.read] ?? "알 수 없음"}${file.after === "same" ? "" : file.after === "missing" ? "(AI가 지움)" : "(AI가 고침)"}`).join(", ")}`);

/** 전문 기준(움직임·접근성·표기): 넣음 / 해당 없음(조건) / 없음(이유). 이 기록이 없던 이전 실행에는 나오지 않는다. */
const expertLines = rules => (Array.isArray(rules) ? rules.map(rule => `전문 기준: ${rule.label} ${rule.status === "PASS" ? `${rule.via === "file" ? "파일로 제공함" : "넣음"}(정본 ${rule.sha?.slice(0, 8) ?? "?"}, ${rule.chars ?? 0}자)` : rule.status === "SKIPPED" ? `해당 없음(${rule.reason})` : `없음(${rule.reason})`}`) : []);
/** 강약·표현 강도 기준을 실제로 넣었는지 보여 준다. 이 확인이 없던 이전 기록에는 나오지 않는다. */
const requiredLines = rules => (Array.isArray(rules) ? rules.filter(rule => rule.status === "NOT_RUN").map(rule => `필수 아닌 규칙 빠짐: ${rule.label}(${rule.reason})`) : []);
const expressionLines = rules => (Array.isArray(rules) ? rules.map(rule => `판단 기준: ${rule.label} ${rule.status === "PASS" ? `넣음${rule.reason ? `(${rule.reason})` : ""}` : `없음(${rule.reason})`}`) : []);

const conflictLines = run => (Array.isArray(run?.open_defects) ? run.open_defects.filter(item => item.carry).map(item => `${item.id === "content" ? item.area : "규칙 충돌(사람이 정할 일)"}: ${item.fixable ? `${item.area} ` : ""}${item.reason}`.replace(/\s+/g, " ")) : []);

/** 도구가 재지 못한 대비·색을 통과로 읽지 않게 보여 준다. 이 항목이 없던 이전 기록에는 나오지 않는다. */
function unmeasuredLines(run) {
  const of = id => (Array.isArray(run?.steps) ? run.steps : []).find(step => step.id === id && step.version === run.final_version);
  const rows = of("checks")?.unmeasured, answers = of("evaluate")?.notice_answers;
  const said = { ok: "평가 AI가 이미지로 보고 괜찮다고 함", issue: "평가 AI가 문제라고 함", unknown: "평가 AI도 모름", unanswered: "평가 AI가 답하지 않음" };
  if (!Array.isArray(rows)) return [];
  return rows.map(row => `  재지 못함(통과 아님): ${row.check} ${row.view} ${row.reason}. ${said[Array.isArray(answers) ? answers.find(item => item.check === row.check && item.view === row.view)?.verdict : ""] ?? "평가 전"}`);
}

/** 별도 결과물이 없다는 것은 평가 AI의 판단이다. 사람이 요청과 맞는지 볼 수 있게 적는다. 이 답이 없던 이전 기록에는 나오지 않는다. */
const outputLines = run => (noOtherOutputs((Array.isArray(run?.steps) ? run.steps : []).find(step => step.id === "evaluate" && step.version === run.final_version)?.output_answers, run?.request_outputs) ? ["별도 결과물 없음(평가 AI 판단)"] : []);

/** 권고는 결함이 아니다. 필수 위반을 권고로 낮춰 적은 경우를 사람이 볼 수 있게 보여 준다. */
function adviceLines(run, runDir) {
  const advice = readAdvice(run, runDir) ?? [];
  return [...advice.slice(0, 5).map(item => `  권고(결함 아님): ${item.area} ${item.fix}`.replace(/\s+/g, " ").slice(0, 300)), ...(advice.length > 5 ? [`  권고 전체: ${advice.length}건`] : [])];
}

/** 남은 문제가 왜 고쳐지지 않았는지. 구조안을 요구한 실행에서만 쓴다. */
function unresolvedWhy(run, item) {
  if (item.unsure === true || item.status === "UNKNOWN") return "확인하지 못함";
  if (item.carry) return "사람이 정할 일";
  const note = run.revision_note ?? "";
  if (note === "revision_budget_short") return "예산이 모자라 고치지 못함";
  if (note === "revision_unchanged") return "수정했으나 바뀐 것이 없음";
  if (note === STOPPED_NOTE) return "수정이나 재평가가 끝나지 않아 앞선 판을 씀";
  if (note.endsWith("_previous_kept")) return "고친 판이 더 나빠 앞선 판을 씀";
  if (run.halt) return `${run.halt.step} 단계에서 멈춤`;
  return run.revisions > 0 ? "수정 1회 뒤에도 남음" : "이것만으로는 자동 수정을 시작하지 않음";
}
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
/** 구조안, 대조, 품질 답. 글은 run.json에 없어 저장된 파일에서 읽는다. 색·문구만 바꾸는 요청에는 받지 않았다는 한 줄만, 부분 수정과 이전 기록에는 아무것도 나오지 않는다. */
function planLines(run, runDir) {
  if (run?.ux_plan?.reason === "style_only") return ["구조안: 받지 않음(색·문구만 바꾸는 요청)"];
  if (!run?.ux_plan?.required || !Array.isArray(run.steps)) return [];
  const made = run.steps.find(step => step.id === "produce")?.plan;
  if (!made) return ["구조안: 받지 못함"];
  let plan;
  try { plan = readPlan(fs.readFileSync(path.join(runDir, `versions/v1/${PLAN_FILE}`)), undefined, run.copy); } catch { return ["구조안: 저장된 파일을 읽지 못함"]; }
  const evaluate = run.steps.find(step => step.id === "evaluate" && step.version === run.final_version && step.plan_answers), written = readJson(path.join(runDir, `evaluation/v${run.final_version}.json`));
  const short = value => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 240), of = (rows, ...verdicts) => rows.filter(item => verdicts.includes(item.verdict));
  const guessed = made.items.filter(item => item.basis === "assumption");
  const lines = [`구조안: ${made.decision === "owner" ? "Owner 결정이 필요해 시안을 만들지 않음" : "제작 전에 받음"}(HTML보다 먼저 썼는지: ${{ yes: "처음 쓴 순서는 먼저임", no: "아님" }[made.written_before_html] ?? "알 수 없음"}). 제작 AI의 말이며 증거가 아님`,
    ...plan.questions.map(item => `  ${made.decision === "owner" ? "Owner 결정 필요" : "Owner가 볼 질문(가정으로 진행함)"}: ${item.question} 이유: ${item.why}`),
    ...guessed.map(({ id }) => `  가정(근거 원문을 확인하지 못함): ${itemLabel(id)}: ${plan.items.find(item => item.id === id).text}`), ...plan.assumptions.map(item => `  가정(제작 AI가 적음): ${item}`)];
  if (!evaluate) return lines;
  const answers = evaluate.plan_answers, quality = evaluate.quality_answers, names = rows => rows.map(item => PLAN_ITEMS[item.id]).join(", ") || "없음", said = (key, id, verdict) => short(written?.[key]?.find(item => item.id === id && item.verdict === verdict)?.reason);
  lines.push(`구조안 대조(평가 AI 판단): 같음 ${of(answers, "same").length}개, 다름 ${of(answers, "different").length}개, 이 화면으로 볼 수 없음 ${of(answers, "not_visible").length}개(${names(of(answers, "not_visible"))}), 확인하지 못함 ${of(answers, "unanswered").length}개. 볼 수 없거나 확인하지 못한 것은 통과가 아님`);
  for (const item of of(answers, "different")) lines.push(`  구조안과 다름(${{ ok: "제품 요구에 맞아 결함 아님", plan_conflict: "구조안이 제품 요구와 어긋남", result_conflict: "화면이 제품 요구와 어긋남" }[item.requirement] ?? "제품 요구에 맞는지 확인하지 못함"}): ${PLAN_ITEMS[item.id]}: ${said("plan", item.id, "different")}`);
  lines.push(`품질 답(평가 AI의 의견이며 사람 승인이나 품질 합격이 아님): ${quality.map(item => `${QUALITY[item.id]} ${{ meets: "모자란 점을 못 찾음", below: "모자람", unknown: "모름" }[item.verdict] ?? "확인하지 못함"}`).join(", ")}`);
  for (const item of (run.open_defects ?? []).filter(row => row.id === "visual" && row.status === "BELOW")) lines.push(`  사람이 볼 미해결 품질 판단: ${item.area}: ${short(item.reason)} (미해결: ${unresolvedWhy(run, item)})`);
  // 의견은 앞의 다섯 건만 보이면 나머지가 고쳐진 것으로 읽힌다. 구조안을 요구한 실행에서는 나머지도 모두 보인다.
  for (const item of (written?.issues ?? []).filter(row => row.severity === "should").slice(5)) lines.push(`  고치지 않은 의견(미해결, 결함 아님): ${short(`${item.area} ${item.fix}`)}`);
  return lines;
}

/** 문구 규칙 전달과 콘텐츠 답. 자동 검사, 필수 콘텐츠 결함, 품질 의견은 서로를 대신하지 않는다. 넣지 않았으면 이유와 넣는 방법을 한 줄로 알린다. 이전 기록에는 아무것도 나오지 않는다. */
function copyLines(run) {
  const copy = run?.copy;
  if (!copy) return [];
  const type = run.request_type, sent = (copy.sections ?? []).filter(item => item.status === "PASS").length, lost = (copy.sections ?? []).some(item => item.status === "NOT_RUN");
  const how = !copy.on ? "넣지 않음" : !copy.sections ? "넣기 전에 멈춤" : !lost ? "전달함" : sent > 0 ? "일부만 전달함" : "전달 못함";
  const head = `문구 규칙: ${how}(요청 유형: ${typeName(type)}, ${TYPE_SOURCE[type.source]})${copy.on ? "" : `. ${copy.notice}`}`;
  if (!copy.on) return [head];
  const lines = [head, ...(copy.sections ?? []).map(item => `문구 규칙: ${item.label} ${item.status === "PASS" ? `전달함(${item.chars}자)` : item.status === "SKIPPED" ? `해당 없음(${item.reason})` : `전달 못함(${item.reason})`}`)];
  if (copy.intro?.notice) lines.push(`문구 규칙: ${copy.intro.notice}`);
  if (copy.voice) lines.push(`제품 말투 정본: ${copy.voice === "given" ? "전달함" : "없음. 말투는 후보안이며 제품에 맞는지 판정하지 않음"}`);
  const answers = (Array.isArray(run.steps) ? run.steps : []).find(step => step.id === "evaluate" && step.version === run.final_version)?.copy_answers;
  if (!answers) return lines;
  const facts = answers.filter(item => ["fact", "guidance"].includes(item.id)), opinions = answers.filter(item => !facts.includes(item)), count = test => facts.filter(test).length;
  lines.push(`필수 콘텐츠 결함(사실과 제품 계약, 행동 안내. 평가 AI 판단): ${count(item => item.verdict === "below")}건, 확인하지 못함 ${count(item => !["below", "meets"].includes(item.verdict))}건. 필수 문구가 빠졌는지는 따로 봄`,
    `콘텐츠 품질 의견(합격 판정 아님): ${opinions.map(item => `${COPY[item.id]} ${{ meets: "모자란 점을 못 찾음", below: "모자람", unknown: "모름" }[item.verdict] ?? "확인하지 못함"}`).join(", ")}`);
  for (const item of (run.open_defects ?? []).filter(row => row.id === "copy-quality" && row.status === "BELOW")) lines.push(`  사람이 볼 미해결 문구 의견: ${item.area}: ${item.reason.replace(/\s+/g, " ").slice(0, 240)} (미해결: ${unresolvedWhy(run, item)})`);
  return lines;
}

/** 파일 도구가 연 경로를 세어 보여 준다. 이 기록이 없던 이전 실행에는 나오지 않는다. */
const openedNote = files => (files === undefined ? "" : files === null ? ", 연 파일 알 수 없음" : `, 연 파일 ${new Set(files.filter(item => item.ok).map(item => item.path)).size}곳(실패 ${files.filter(item => !item.ok).length}건)`);

/** 실행 종류가 완료를 막으면 사유를 적는다. 옛 기록처럼 종류를 모르는 경우(run_kind_unknown)와 시험용·평가만(not_production_run)을 나눈다. 종료 코드는 바뀌지 않는다. */
const kindReasons = kind => (kind === "unknown" ? ["run_kind_unknown"] : ["test", "evaluation_only"].includes(kind) ? ["not_production_run"] : []);

/** record는 세 줄 요약에만 쓰는 기록이다. verify는 자세한 내용 없이 세 줄만 보여 준다. */
function summarize({ status, run, runDir, reasons = [], record = run, kind }) {
  // 첫 줄에 실행 종류를 적는다. 시험용·평가만·종류 불명은 완료로 세지 않는다는 말을 먼저 보여 준다.
  const FIRST = { test: "시험용 실행: 완료로 세지 않음(실제 실행기 실행이 아님)", evaluation_only: "평가만 한 실행: 완료로 세지 않음" };
  const SHORT = { test: "실행 종류: 시험용", evaluation_only: "실행 종류: 평가만 함" };
  // 미완료로 내린 시험용·평가만 실행은 종류 줄이 첫 줄이다. 무효·실패·멈춤은 원래 첫 줄을 앞에 두고 종류를 덧붙인다.
  const head = kind === "unknown" ? `실행 종류 확인 안 됨: ${LABEL[status] ?? status}`
    : status === "INCOMPLETE" && FIRST[kind] ? FIRST[kind]
    : SHORT[kind] ? `${LABEL[status] ?? status} (${SHORT[kind]})`
    : LABEL[status] ?? status;
  const lines = [head, ...verdictLines({ status, run: record, runDir })];
  if (run) {
    // 사람이 정할 규칙 충돌이 10건 제한에 가려지지 않게 먼저 보여 준다.
    const open = run.open_defects ?? [];
    // 확인 필요(확인 못 함·모름)는 남은 결함과 섞지 않고 따로 묶는다. 수정 요청에서 뺐으니 사람이 보는 곳이 여기다.
    const unsure = open.filter(item => item.unsure === true || item.status === "UNKNOWN"), groups = new Map();
    for (const item of unsure) { const line = openLine(item, { withView: false }); groups.set(line, (groups.get(line) ?? 0) + 1); }
    for (const [line, count] of groups) lines.push(`  확인 필요: ${line}${count > 1 ? ` (${count}곳)` : ""}`);
    const judgedTaste = run.ux_plan?.required || run.copy?.on, settled = judgedTaste ? open.filter(item => item.status !== "BELOW") : open;
    lines.push(...planLines(run, runDir), ...copyLines(run));
    for (const defect of [...open.filter(item => item.carry), ...settled.filter(item => !item.carry)].filter(item => !unsure.includes(item)).slice(0, 10)) {
      lines.push(`  남은 결함: ${openLine(defect)}${judgedTaste ? ` (미해결: ${unresolvedWhy(run, defect)})` : ""}`);
    }
    if ((run.open_defects ?? []).length > 10) lines.push(`  남은 결함 전체: ${run.open_defects.length}건`);
    const judged = run.steps.find(step => step.id === "evaluate" && step.version === run.final_version)?.required_judgement;
    if (judged) {
      lines.push(`필수 문구·조작 ${new Set(run.required.map(item => item.id)).size}개 중 원문이 없는 항목 ${judged.length}개(디자인 품질과 별개)`);
      const why = { requested: "요청에 따라 바뀜", rephrased: "다르게 표현함", missing: "빠짐(결함)", conflict: "상태의 뜻과 어긋남(제품 결정 필요)" }, unsure = { unanswered: "평가 AI의 답이 없거나 서로 달라 확인하지 못함(결함)" };
      // 평가자의 이유는 요청 내용을 담을 수 있어 run.json에 복사하지 않고 평가 파일에서 읽는다.
      let reasons = [];
      try { reasons = JSON.parse(fs.readFileSync(path.join(runDir, `evaluation/v${run.final_version}.json`), "utf8")).missing ?? []; } catch { /* 파일이 바뀐 것은 verify가 알린다 */ }
      const said = id => reasons.find(item => item.id === id)?.reason?.replace(/\s+/g, " ").slice(0, 200);
      for (const item of judged) lines.push(`  ${item.id} [${item.states.join(", ")}]: ${item.verified ? why[item.verdict] : unsure[item.verdict] ?? `${why[item.verdict]}이라고 했으나 확인하지 못함(결함)`}${item.quote ? ` → "${item.quote}"` : ""}${said(item.id) ? `. 평가자 이유: ${said(item.id)}` : ""}`);
    }
    const of = id => run.steps.find(step => step.version === run.final_version && (Array.isArray(id) ? id : [id]).includes(step.id));
    const claims = of("checks")?.claims;
    if (claims) {
      lines.push(`실행기가 확인한 것: 화면 ${of("render")?.views?.length ?? 0}개 측정, 평가자가 연 이미지 ${of("evaluate")?.images_read?.length ?? 0}장, 인용 ${claims.quotes.length}개 중 ${claims.quotes.filter(item => item.verified).length}개는 넣어 준 자료에 같은 문장이 있음(근거로 맞는지는 별개)`);
      if (claims.status !== "provided") lines.push("  제작 AI가 추가한 기능과 근거를 적지 않음");
      if (claims.skipped.quotes + claims.skipped.additions > 0) lines.push(`  코드가 읽지 못한 항목: 인용 ${claims.skipped.quotes}개, 추가 항목 ${claims.skipped.additions}개`);
      // 이름은 run.json에 옮기지 않고 제작 AI가 쓴 파일에서 읽는다.
      let written = [];
      try { written = parseClaims(fs.readFileSync(path.join(runDir, `versions/v${run.final_version}/claims.json`))).additions; } catch { /* 파일이 없거나 바뀐 것은 verify가 알린다 */ }
      const basis = { request: "요청", source: "제품 자료", proposal: "신규 제안" };
      for (const item of claims.additions) lines.push(`  추가 항목(제작 AI가 적은 근거): ${written.find(row => row.position === item.position)?.name.slice(0, 80) ?? `${item.position}번째`}, ${basis[item.basis]}${item.source_given === false ? "(그 자료를 넣은 적 없음)" : item.basis === "proposal" && item.shown_as_proposal !== true ? "(화면의 제안 표시를 코드가 확인하지 못함)" : ""}`.replace(/\s+/g, " "));
      const said = of(["produce", "revise"])?.producer_statement;
      if (said) lines.push(`제작 AI의 말(확인된 증거 아님): ${path.join(runDir, said.path)}`);
    }
    lines.push(...outputLines(run), ...unmeasuredLines(run), ...adviceLines(run, runDir));
    if (run.blocked) lines.push(`이유: ${run.blocked.message}`);
    else if (run.halt) lines.push(`멈춘 단계: ${run.halt.step}, 이유: ${run.halt.reason}`);
    if (run.revision_note === "revision_budget_short") lines.push("고친 판을 다시 평가할 돈까지 남지 않아 수정을 시작하지 않았습니다. 평가를 마친 판을 그대로 전달합니다.");
    // 고치다 멈춰 완료가 아니어도 평가를 마친 판과 그 기록이 어디 있는지 알린다.
    if (run.halt?.result === "INCOMPLETE" && run.halt.version > run.final_version && of("evaluate")?.gates) lines.push(`${run.final_version}판은 평가까지 마쳤지만 필수 결함이 남아 있어 완료로 전달하지 않음. 평가 기록: ${path.join(runDir, `evaluation/v${run.final_version}.json`)}`);
    if (run.revision_stop) lines.push(`수정이 멈춘 단계: ${run.revision_stop.step}, 이유: ${run.revision_stop.reason}`);
    if (keptLine(run.revision_note)) lines.push(keptLine(run.revision_note));
    lines.push(...revisionLines(run), ...dataLines(run), ...externalLines(run));
    if (run.deliverables) lines.push(`필수 산출물: ${run.deliverables.map(file => `${file}(${of("deliver")?.delivered?.some(item => item.file === file) ? "전달 때 파일, 렌더, 평가가 같은 것인지 확인함" : "확인하지 못함"})`).join(", ")}`);
    if (run.final_version) lines.push(`시안 파일: ${path.join(runDir, `versions/v${run.final_version}/index.html`)} (제품 반영 승인 아님)`, `화면 이미지: ${path.join(runDir, `render/v${run.final_version}`)}`);
    // 목적지를 비교한 실행만 한계 한 줄을 붙인다(다른 실행은 바꾸지 않는다).
    if (run.steps.some(step => step.contract_link_limit)) lines.push("한계: 도구가 못 보는 링크가 있을 수 있음(목적지는 도구가 보이는 링크만 비교함)");
    lines.push("단계:", ...run.steps.map(step => `  ${step.id}${step.version ? ` v${step.version}` : ""}: ${step.status}${step.reason ? ` (${step.reason})` : ""} ${(step.ms / 1000).toFixed(1)}초`));
    if (run.ai_calls.length > 0) {
      lines.push(`AI 호출 ${run.ai_calls.filter(call => call.status !== "NOT_RUN").length}회, 비용 ${Number(run.cost_usd ?? 0).toFixed(3)}달러${run.cost_has_estimate ? "(모르는 비용은 상한으로 계산)" : ""}`);
      for (const call of run.ai_calls) lines.push(`  ${call.step} ${call.attempt}회차: ${call.status}${call.reason ? ` (${call.reason})` : ""}, 요청 ${call.requested_model}, 실제 ${call.served_models.join(", ") || "모름"}, ${call.cost_usd ?? "모름"}달러, ${(call.ms / 1000).toFixed(1)}초${openedNote(call.files_opened)}`);
    }
    lines.push(...expressionLines(run.expression_rules), ...requiredLines(run.required_rules), ...expertLines(run.expert_rules), ...fileDetailLines(run));
    if (run.review_lenses) lines.push(`렌더 검토 관점: ${run.review_lenses.status === "PASS" ? `${run.review_lenses.count}개를 ${run.review_lenses.given_as_questions ? "제작·수정에는 질문으로, 평가에는 검토 기준으로" : "평가에"} 넣음(관점마다 따로 답한 기록은 없음)` : `평가에 넣지 못함(${run.review_lenses.reason})`}`);
    if (run.experience) lines.push(`과거 사례: ${run.experience.selected.map(item => `${item.file}@${item.sha?.slice(0, 8)}${item.basis ? `(${CASE_BASIS[item.basis]})` : ""}`).join(", ") || `0건(${run.experience.reason})`}`);
    if (run.screen_pattern?.status === "PASS") lines.push(`화면 기본 구성: ${run.screen_pattern.sections.map(row => row.id).join(", ")} 절을 전달함(고른 이유: ${{ setting: "화면 설정의 pattern", signal: "원본의 입력칸·폼", request: "요청문이 가리킨 화면" }[run.screen_pattern.by]})`);
    if (run.screen_pattern?.notice) lines.push(`화면 기본 구성: ${run.screen_pattern.reason}`);
    lines.push(...choiceLines(run.request_type, run.omitted_sources, run.blind_test));
    lines.push(`확인하지 않은 것(NOT_RUN): ${(run.not_verifiable ?? []).filter(item => item.id !== PRODUCT_APPLICATION.id).map(item => item.reason).join(" / ")}`);
  }
  // 실행 종류: 가짜 AI나 평가만 한 실행은 완료로 세지 않고, 옛 기록은 종류를 알 수 없다고 적는다.
  if (reasons.length > 0) lines.push(`확인 결과: ${reasons.slice(0, 10).join(", ")}`);
  // 이 항목이 없던 이전 기록과 읽을 수 없는 기록에서도 같은 안내를 보여 준다.
  lines.push(`제품 적용: 확인하지 않음(NOT_RUN). ${PRODUCT_APPLICATION.reason}. 디자인 상태와 별개다.`, `  이어서 남길 것: ${PRODUCT_APPLICATION.record.join(", ")}. 틀은 skills/design/references/evidence.md의 "제품 적용 기록"`);
  if (runDir) lines.push(`실행 기록: ${runDir}`);
  return lines.join("\n");
}

const gapNotice = gap => gap.needed === false ? `알림: ${gap.reason}. 부분 수정이라 없어도 한계로 세지 않습니다.` : `주의: ${gap.reason}. ${gap.registered ? '완료가 아니라 "한계 있음"으로 끝납니다' : '이번 요청에 필요한 자료면 "한계 있음"으로 끝날 수 있습니다'}.`;

const outputNotice = kind => `주의: 요청이 ${kind}도 달라고 한 것으로 읽힙니다. 이 실행기는 화면 시안만 만들어 "한계 있음"으로 끝납니다.`;

function printContext(info) {
  return [
    `자료 확인 통과: ${info.product}/${info.screen}, AI 호출 0회`,
    `이름 ${info.name.join(" / ")}, 모드 ${info.modes.join(", ")}, 상태 ${info.states.join(", ")}`,
    `색: 밝은 화면 ${info.colors.light}개, 어두운 화면 ${info.colors.dark}개, 못 푼 값 ${info.colors.unresolved.length}개`,
    `받지 못한 자료: ${info.missing.join(", ") || "없음"}`,
    ...info.gaps.map(gap => gapNotice(gap)), ...info.request_outputs.map(outputNotice),
    ...missedRulesLine({ expression_rules: info.expression_rules, required_rules: info.required_rules, expert_rules: info[HUMAN_EXPERT] }, "전달 못할 디자인 규칙", "이 규칙 없이 만들게 됨"),
    ...(info.required > 0 ? [`필수 문구·조작: ${info.required}개, 모두 원본에 있음`] : []),
    ...(info.content_contract.items.length + info.content_contract.states.length > 0 || info.content_contract.common.status !== "unknown" ? [contractLine(info.content_contract)] : []),
    `넣을 글자 수: ${info.input.chars} / 상한 ${info.input.limit}`,
    ...info.input.files.map(file => `  ${String(file.chars).padStart(7)}자  ${file.label}${file.partial ? " (일부)" : ""}${file.kinds ? ` [${file.kinds.join(", ")}]` : ""}`),
    ...expressionLines(info.expression_rules), ...requiredLines(info.required_rules), ...expertLines(info[HUMAN_EXPERT]), ...choiceLines(info.request_type, info.omitted_sources, info.blind_test), `제작 전 구조안: ${{ redesign: "받음", partial: "받지 않음(부분 수정)", style_only: "받지 않음(색·문구만 바꾸는 요청)" }[info.ux_plan.reason]}`, ...copyLines(info),
    `과거 사례: ${info.experience.status} ${info.experience.reason ?? ""} ${info.experience.selected.map(item => `${item.file} (${CASE_BASIS[item.basis]}${item.matched.length > 0 ? `: ${item.matched.join("; ")}` : ""})`).join(", ")}`.trimEnd(),
    "출처:", ...[...new Set(info.sources.map(item => `  ${path.basename(item.repo)} ${item.ref} ${item.sha}`))],
  ].join("\n");
}

async function main(argv) {
  const options = parse(argv);
  const print = (value, human) => process.stdout.write(`${options.json ? JSON.stringify(value, null, 2) : human}\n`);
  if (["verify", "status"].includes(options.command)) {
    const runDir = path.resolve(options.paths[0]);
    const { status, reasons, run } = verifyRun(runDir);
    const kind = run ? runKind(run) : "unknown";
    const shownReasons = [...reasons, ...(run ? kindReasons(kind) : [])];
    if (options.command === "verify") print({ status, product_application: PRODUCT_APPLICATION, reasons: shownReasons, run_dir: runDir, kind }, [summarize({ status, reasons, runDir, record: run, kind }), ...planLines(run, runDir), ...copyLines(run), ...conflictLines(run), ...outputLines(run), ...unmeasuredLines(run), ...adviceLines(run, runDir)].join("\n"));
    else print({ status, product_application: PRODUCT_APPLICATION, reasons: shownReasons, run_dir: runDir, kind, run }, summarize({ status, reasons, run, runDir, kind }));
    return EXIT[status];
  }
  const common = { configPath: options.config, productId: options.product, screenId: options.screen };
  if (options.command === "context") {
    try {
      const info = previewContext({ ...common, request: options["request-file"] ? readRequestFile(options["request-file"]) : "" });
      print({ status: "PASS", ...info }, printContext(info));
      return 0;
    } catch (error) {
      if (!(error instanceof BlockedError)) throw error;
      print({ status: "BLOCKED", code: error.code, message: error.message, input: error.detail }, [`멈춤: ${error.message}`, ...(error.detail?.files ?? []).map(file => `  ${String(file.chars).padStart(7)}자  ${file.label}`)].join("\n"));
      return EXIT.BLOCKED;
    }
  }
  let stopping = false;
  for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]]) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      void killActiveProcesses().finally(() => { removeActiveScratch(); process.exit(code); });
    });
  }
  const { runDir, run } = await runDesign({
    ...common, request: readRequestFile(options["request-file"]), adapter: createClaudeCliAdapter(),
    model: options.model ?? process.env.OH_MY_AI_DESIGN_MODEL, effort: options.effort ?? process.env.OH_MY_AI_DESIGN_EFFORT,
    stateRoot: options.out ? path.resolve(options.out) : undefined,
    deliverables: options.deliver?.split(",").map(name => name.trim()),
    onContext: (gaps, outputs) => { for (const line of [...gaps.map(gap => gapNotice(gap)), ...outputs.map(outputNotice)]) process.stderr.write(`${line}\n`); },
    onProgress: step => { if (step && !options.json) process.stderr.write(`[${step.id}${step.version ? ` v${step.version}` : ""}] ${step.reason === "running" ? "시작" : step.status}\n`); },
  });
  const checked = verifyRun(runDir);
  const kind = checked.run ? runKind(checked.run) : "unknown";
  const shownReasons = [...checked.reasons, ...(checked.run ? kindReasons(kind) : [])];
  print({ status: checked.status, product_application: PRODUCT_APPLICATION, reasons: shownReasons, run_dir: runDir, kind, run: checked.run }, summarize({ ...checked, runDir, kind }));
  return EXIT[checked.status];
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) { process.stderr.write(`${error.message}\n\n${USAGE}\n`); process.exitCode = 2; }
  else { process.stderr.write(`실패: ${error.code ?? error.name}: ${error.message}\n`); process.exitCode = 1; }
}
