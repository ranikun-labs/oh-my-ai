// 도구 harness_route (읽기 전용). 계약: contracts/harness-route.schema.json.
// 자연어 요청에서 하네스 스킬 후보를 최대 3개 고른다. 호출을 강제하지 않는다 (Host 판단).
// 요청 원문은 저장하지도, 로그에 남기지도, 응답에 되돌려 싣지도 않는다 (응답의 why는 색인 쪽 키워드만 쓴다).
// 매칭은 skills/skill-index.json의 routing.triggers·keywords·task_types를 쓰는 단순 일치다.
// scripts/prompt-routing-hook.mjs는 훅 부작용이 있어 가져오지 않는다.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { schemaErrors } from "./json-schema-lite.mjs";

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

/** 입력 검사. 반환: 오류 문자열 배열 (빈 배열이면 통과). 오류 메시지에 입력 값을 넣지 않는다. */
export function validateToolInput(args) {
  const contract = loadToolContract();
  return schemaErrors(args, contract.input, contract.input, "input");
}

/** 출력 검사. */
export function outputErrors(output) {
  const contract = loadToolContract();
  return schemaErrors(output, contract.output, contract.output, "output");
}

/** 색인 읽기. 테스트는 index를 직접 넣는다. 운영은 저장소의 skills/skill-index.json을 읽는다. */
export function loadSkillIndex(indexPath = INDEX_PATH) {
  const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  if (!parsed || !Array.isArray(parsed.skills)) throw new Error("skill-index 형식 오류");
  return parsed;
}

const norm = value => String(value).normalize("NFC").toLowerCase();

/** 한 스킬의 일치 점수와 이유(색인에 있는 값만). 점수 0이면 후보가 아니다. */
export function scoreSkill(skill, { request, taskType }) {
  const routing = skill.routing ?? {};
  const req = norm(request);
  const reasons = [];
  let score = 0;
  if (taskType && Array.isArray(routing.task_types) && routing.task_types.includes(taskType)) {
    score += 3;
    reasons.push(`작업 유형 ${taskType}`);
  }
  if (typeof skill.name === "string" && req.includes(norm(skill.name))) {
    score += 3;
    reasons.push("스킬 이름 일치");
  }
  for (const trigger of Array.isArray(routing.triggers) ? routing.triggers : []) {
    for (const value of Array.isArray(trigger?.values) ? trigger.values : []) {
      if (typeof value !== "string" || value === "") continue;
      const isIntent = trigger.kind === "intent";
      const hit = req.includes(norm(value)) || (isIntent && taskType === value);
      if (hit) {
        score += 2;
        reasons.push(`${isIntent ? "의도" : "키워드"} 일치: ${value}`);
      }
    }
  }
  const keywords = routing.keywords && typeof routing.keywords === "object" ? routing.keywords : {};
  for (const list of Object.values(keywords)) {
    for (const value of Array.isArray(list) ? list : []) {
      if (typeof value === "string" && value !== "" && req.includes(norm(value))) {
        score += 1;
        reasons.push(`보조 키워드 일치: ${value}`);
      }
    }
  }
  return { score, reasons };
}

/**
 * 후보 선택. hidden 스킬은 제외한다. 점수 내림차순, 같으면 이름순, 최대 3개.
 * 반환: { candidates, note }. 후보가 없으면 빈 배열과 안내 문장을 준다.
 */
export function selectCandidates(index, { request, task_type: taskType } = {}) {
  const scored = [];
  for (const skill of index.skills) {
    if (!skill || typeof skill !== "object" || typeof skill.name !== "string") continue;
    if (skill.routing?.visibility === "hidden") continue;
    const { score, reasons } = scoreSkill(skill, { request, taskType });
    if (score > 0) scored.push({ skill, score, reasons });
  }
  scored.sort((a, b) => b.score - a.score || (a.skill.name < b.skill.name ? -1 : a.skill.name > b.skill.name ? 1 : 0));
  const candidates = scored.slice(0, MAX_CANDIDATES).map(({ skill, reasons }) => {
    const risk = skill.routing?.risk_level;
    return {
      name: skill.name.slice(0, 80),
      summary: String(skill.summary ?? "").slice(0, 400),
      why: reasons.slice(0, 3).join(", ").slice(0, 300) || "일치 근거 없음",
      risk_level: RISK_LEVELS.has(risk) ? risk : "medium",
      next: "harness_procedure로 절차를 받는다",
    };
  });
  return {
    candidates,
    note: candidates.length === 0 ? "일치하는 하네스 스킬이 없다. 일반 원칙만 적용한다." : null,
  };
}

/** 도구 본체. args는 이미 validateToolInput을 통과했다고 가정한다. */
export function runHarnessRoute(args, { index } = {}) {
  const source = index ?? loadSkillIndex();
  const { candidates, note } = selectCandidates(source, args);
  return { schema_version: 1, tool_schema_version: TOOL_SCHEMA_VERSION, candidates, note };
}
