// 도구 harness_route (읽기 전용). 계약: contracts/harness-route.schema.json.
// 자연어 요청을 공개 절차 6개 중 하나에 잇는다. 추천은 harness_procedure로 실제 제공되는 절차만 가리킨다.
// 연결 절차가 없는 스킬은 추천하지 않는다 (원격 미지원, 응답에서 제외).
// 요청 원문은 저장하지도, 로그에 남기지도, 응답에 되돌려 싣지도 않는다 (why는 계약 쪽 키워드만 쓴다).
// 매칭은 contracts/harness-procedures.v1.json의 route.keywords·route.task_types 단순 일치다.
// 이것은 서버의 연결 규칙이며, Host가 실제로 이 도구를 고르는지는 증명하지 않는다.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { schemaErrors } from "./json-schema-lite.mjs";
import { loadProcedureSummaries } from "./harness-procedure.mjs";
// RPL-113: Hook과 같은 전처리(인용 제거, 부정 절 분리, 메타 질문 판정). 규칙 원본은 scripts/lib/routing-clauses.mjs.
import { analyzeRouting, classifyKeywordMatches } from "../../../scripts/lib/routing-clauses.mjs";

export const TOOL_NAME = "harness_route";
export const TOOL_SCHEMA_VERSION = 1;
export const MAX_CANDIDATES = 3;

const CONTRACT_PATH = fileURLToPath(new URL("../../../contracts/harness-route.schema.json", import.meta.url));
const INDEX_PATH = fileURLToPath(new URL("../../../skills/skill-index.json", import.meta.url));
const RISK_LEVELS = new Set(["low", "medium", "high"]);

let cachedContract = null;
export function loadToolContract() {
  if (cachedContract === null) cachedContract = JSON.parse(fs.readFileSync(CONTRACT_PATH, "utf8"));
  return cachedContract;
}

/** 입력 검사. 반환: 오류 문자열 배열. 오류 메시지에 입력 값을 넣지 않는다. */
export function validateToolInput(args) {
  const contract = loadToolContract();
  return schemaErrors(args, contract.input, contract.input, "input");
}

/** 출력 검사. */
export function outputErrors(output) {
  const contract = loadToolContract();
  return schemaErrors(output, contract.output, contract.output, "output");
}

/** 색인에서 hidden 스킬 이름만 뽑는다. 운영은 저장소의 skills/skill-index.json을 읽는다. */
export function loadHiddenSkillNames(indexPath = INDEX_PATH) {
  const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  if (!parsed || !Array.isArray(parsed.skills)) throw new Error("skill-index 형식 오류");
  return new Set(parsed.skills.filter(s => s?.routing?.visibility === "hidden").map(s => s.name));
}

const norm = value => String(value).normalize("NFC").toLowerCase();

/** 한 절차의 일치 점수와 이유(계약에 있는 값만). 점수 0이면 후보가 아니다. */
export function scoreProcedure(procedureId, route, { request, taskType }) {
  const req = norm(request);
  const reasons = [];
  let score = 0;
  if (taskType && Array.isArray(route.task_types) && route.task_types.includes(taskType)) {
    score += 3;
    reasons.push(`작업 유형 ${taskType}`);
  }
  for (const keyword of Array.isArray(route.keywords) ? route.keywords : []) {
    if (typeof keyword === "string" && keyword !== "" && req.includes(norm(keyword))) {
      score += 2;
      reasons.push(`키워드 일치: ${keyword}`);
    }
  }
  return { score, reasons };
}

/**
 * 후보 선택. 점수 내림차순, 같으면 절차 이름순, 최대 3개.
 * hiddenSkills에 들어 있는 스킬과 연결된 절차는 제외한다.
 * 반환: { candidates, note }. 일치가 없으면 빈 배열과 안내 문장을 준다.
 */
// RPL-113 m-01: "개발 결과 보고"의 '개발'은 개발 착수 의도가 아니다. 약한 키워드만 맞고 보고 의도가 있으면 착수 절차에서 뺀다.
const WEAK_KEYWORDS = { dev_main_flow: ["개발"] };
const REPORT_INTENT = /보고/;
// m-01 R2: '개발 결과'는 끝난 개발의 결과 물건을 가리킨다. '개발하고 결과 보고'처럼 착수 뒤 보고는 여기 해당하지 않는다.
const COMPLETED_DEV_RESULT = /개발\s*결과/;

/**
 * 명령 이름 비교용 정규화: 대소문자·공백·구분자(-, _)를 모두 없앤다.
 * 절차 ID(dev_main_flow)·스킬 이름(dev-main-flow)·입력의 혼합 표기(dev-main_flow)가 모두 같은 값이 된다.
 */
function squashCommandText(value) {
  return String(value).toLowerCase().replace(/[\s_-]/g, "");
}

/** 절차의 명령 이름 토큰(절차 ID, 스킬 이름). 짧은 이름(f1)도 포함한다. */
function commandTokens(id, route) {
  return [id, route.skill].filter(Boolean).map(squashCommandText).filter(token => token.length >= 2);
}

/**
 * M-01 R3: 부정 절(text)에 절차의 명령 이름이 어떤 표기로든 있으면 true.
 * 금지 문맥(하지 마, 쓰지 말고 등)에서만 쓴다. 짧은 이름은 부정 절 안에서만 식별된다.
 */
function negatedCommandMention(negText, id, route) {
  const squashed = squashCommandText(negText);
  return commandTokens(id, route).some(token => squashed.includes(token));
}

// RPL-113 m-01 R3: 명시적 개발 행위("개발해줘", "개발하고")가 있으면 보고 절이 있어도 착수 절차를 뺄 수 없다.
const DEV_ACTION = /개발\s*(?:해|하)/;

export function selectCandidates(summaries, { request, task_type: taskType } = {}, hiddenSkills = new Set()) {
  // RPL-113: 인용 제거 → 부정 절 분리. 부정 절 또는 범위 불명확 절차는 후보가 아니다. 고위험 절차는 묵시 후보가 아니다.
  const analysis = analyzeRouting(request ?? "");
  // m-02: 스킬 이름만 언급한 메타 질문에는 절차를 추천하지 않는다(task_type 점수 포함).
  if (analysis.metaQuestion) return { candidates: [], note: "스킬 이름만 언급한 질문이라 실행할 절차를 추천하지 않는다." };
  const scored = [];
  let excludedByNegation = false;
  for (const [id, entry] of Object.entries(summaries.procedures)) {
    const route = entry.route;
    if (!route) continue;
    if (route.skill && hiddenSkills.has(route.skill)) continue;
    if (route.risk_level === "high") continue;
    const keywords = Array.isArray(route.keywords) ? route.keywords : [];
    const hits = classifyKeywordMatches(analysis, keywords);
    // M-01 R3: 명령 이름(절차 ID·스킬 이름)이 부정 절에 있으면 키워드와 같게 제외한다. task_type 점수로 되살리지 않는다.
    if (hits.negated.length > 0 || negatedCommandMention(analysis.negText, id, route)) {
      excludedByNegation = true;
      continue;
    }
    const weak = WEAK_KEYWORDS[id] ?? [];
    // 약한 키워드만 맞고, '개발 결과' 보고이며 개발 행위가 없을 때만 착수 절차에서 뺀다 (m-01 R3).
    const reportOfCompletedDev = REPORT_INTENT.test(analysis.affText) && COMPLETED_DEV_RESULT.test(analysis.affText) && !DEV_ACTION.test(analysis.affText);
    if (weak.length > 0 && hits.affirmative.length > 0 && hits.affirmative.every(k => weak.includes(k)) && reportOfCompletedDev) continue;
    const { score, reasons } = scoreProcedure(id, route, { request: analysis.affText, taskType });
    if (score > 0) scored.push({ id, entry, route, score, reasons });
  }
  scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const candidates = scored.slice(0, MAX_CANDIDATES).map(({ id, entry, route, reasons }) => ({
    name: id,
    procedure: id,
    summary: String(route.summary ?? entry.title).slice(0, 400),
    why: reasons.slice(0, 3).join(", ").slice(0, 300) || "일치 근거 없음",
    risk_level: RISK_LEVELS.has(route.risk_level) ? route.risk_level : "medium",
    callable: true,
    next: `harness_procedure({procedure: "${id}"})로 절차를 받는다`,
  }));
  // 부정·범위 불명확으로 뺀 절차는 진단 문장으로만 알린다(후보로 노출하지 않는다).
  const negationNote = excludedByNegation ? "실행을 금지했거나 범위가 불명확한 표현이 있어 일부 절차를 후보에서 뺐다." : "";
  const note = candidates.length === 0
    ? ["일치하는 절차가 없다. 일반 원칙만 적용한다. 원격에서 제공하지 않는 스킬은 추천하지 않는다.", negationNote].filter(Boolean).join(" ")
    : (negationNote || null);
  // uncappedCount: 상한(MAX_CANDIDATES) 적용 전 일치 수. 상한 테스트가 실제로 자르는 입력인지 확인하는 근거다.
  return { candidates, note, uncappedCount: scored.length };
}

/** 도구 본체. args는 이미 validateToolInput을 통과했다고 가정한다. */
export function runHarnessRoute(args, { procedures, hiddenSkills } = {}) {
  const summaries = procedures ?? loadProcedureSummaries();
  const hidden = hiddenSkills ?? loadHiddenSkillNames();
  const { candidates, note } = selectCandidates(summaries, args, hidden);
  return { schema_version: 1, tool_schema_version: TOOL_SCHEMA_VERSION, candidates, note };
}
