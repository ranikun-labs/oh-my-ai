// 디자인 전용: 화면에 있어야 할 콘텐츠를 무엇까지 지켜야 하는지로 나눈다. 분류와 상태의 뜻은 설정(제품 계약)에서만 온다.
import { BlockedError, sha256 } from "./context.mjs";

const block = message => { throw new BlockedError("config_invalid", message); };
const filled = value => typeof value === "string" && value.trim() !== "" && value.length <= 500;
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

/** 표시가 없는 항목(null)은 분류 전과 똑같이 원문을 찾고, 없으면 평가 AI가 이유를 답한다. */
export const CLASS_LABEL = { exact: "원문 그대로", meaning: "뜻 유지", flexible: "개선 가능", decision: "제품 결정 필요", null: "분류 안 됨" };
const OUTCOME = { success: "성공", failure: "실패", progress: "진행 중", empty: "비어 있음", info: "안내" };
/** 측정 도구는 찾을 문구를 준 화면의 글자만 돌려준다. 뜻만 물을 화면에는 모든 시안에 있는 표시줄 문구를 대신 준다. */
export const SCREEN_PROBE = { id: "screen:text", kind: "text", text: "제품 반영 승인 아님" };
// 등록한 파일에 화면 공통 하단이 있다는 표시. 카드나 대화상자의 아래쪽 부품은 공통 하단이 아니다.
const FOOTER = /<footer\b|role=["']contentinfo["']|<(?=[A-Z])(?!\w*(?:Card|Dialog|Modal|Table|Sheet|Drawer)Footer\b)\w*Footer\b/;
const ATTRS = "(?:[^>{]|\\{[^{}]*\\})*";
/** 하단의 글이 자료에 그대로 있는지. 다른 부품이나 변수로만 적힌 부분이 있으면 전부를 알 수 없으므로 있다고 보지 않는다. */
function footerWritten(source) {
  const found = [...source.matchAll(new RegExp(`<(footer)\\b${ATTRS}>([\\s\\S]*?)</footer>|<(\\w+)\\b${ATTRS}role=["']contentinfo["']${ATTRS}>([\\s\\S]*?)</\\3>`, "g"))].map(match => match[2] ?? match[4]);
  return found.some(inner => {
    const body = inner.replace(/<!--[\s\S]*?-->|\{\s*\/\*[\s\S]*?\*\/\s*\}|\{\s*(["'`])\s*\1\s*\}/g, " ");
    if (new RegExp(`<[A-Z][\\w.]*\\b${ATTRS}/>`).test(body)) return false;
    const words = body.replace(new RegExp(`<${ATTRS}>`, "g"), " ");
    return !/[{}]/.test(words) && /[\p{L}\p{N}]{2,}/u.test(words);
  });
}

export function classOf(item) {
  if (item.class === undefined) return null;
  if (!["exact", "meaning", "flexible", "decision"].includes(item.class)) block(`${item.id}: class는 exact, meaning, flexible, decision 중 하나입니다.`);
  return item.class;
}

/** 상태의 뜻과 다음 행동(선택). 적지 않은 상태는 묻지 않는다. */
export function readStateMeanings(screen) {
  const listed = screen.stateMeanings ?? {};
  if (!isObject(listed)) block("stateMeanings는 상태 이름을 열쇠로 하는 객체여야 합니다.");
  return Object.entries(listed).map(([state, value]) => {
    if (!screen.states.includes(state) || !isObject(value) || !Object.hasOwn(OUTCOME, value.outcome) || !filled(value.meaning) || (value.next !== undefined && !filled(value.next))) {
      block(`stateMeanings.${state}에는 화면에 있는 상태 이름과 outcome(${Object.keys(OUTCOME).join("|")}), meaning, 선택으로 next(다음 행동)가 필요합니다.`);
    }
    return { state, outcome: value.outcome, meaning: value.meaning, next: value.next ?? null };
  });
}

/** 여러 화면을 감싸는 안내(하단 링크, 고지)를 이 화면의 모든 상태에 요구한다. 일부러 뺀 것은 이유가 있어야 한다. */
export function commonItems(product, screen) {
  const listed = product.commonNotices ?? [], left = screen.commonOmitted ?? [];
  if (!Array.isArray(listed) || !Array.isArray(left)) block("commonNotices와 commonOmitted는 목록이어야 합니다.");
  for (const item of left) if (!isObject(item) || !filled(item.reason) || !(item.id === "*" || listed.some(row => row?.id === item.id))) block("commonOmitted에는 commonNotices에 있는 id(전부면 *)와 뺀 이유(reason)가 필요합니다.");
  const all = left.some(item => item.id === "*"), kept = listed.filter(item => !all && !left.some(row => row.id === item?.id));
  return { items: kept.flatMap(item => screen.states.map(state => ({ class: "exact", ...item, state }))), omitted: left.map(({ id, reason }) => ({ id, reason })), all };
}

/** given은 AI에게 준 글, registered는 등록한 파일 전체다. 계약에 없는데 자료에 있으면 묻고, 보내지 않은 곳에만 있으면 확인하지 못한 것이다. */
export function commonStatus({ items, omitted, all }, { given, registered }) {
  if (items.length > 0) return "contract";
  if (all || omitted.length > 0) return "omitted";
  return given.some(footerWritten) ? "in_material" : registered.some(text => FOOTER.test(text)) ? "not_given" : "unknown";
}

const byId = items => [...new Set(items.map(item => item.id))].map(id => { const rows = items.filter(item => item.id === id); return { ...rows[0], states: rows.map(item => item.state) }; });

/** 원문 일치로는 알 수 없어 평가 AI가 하나씩 답할 것. 쌍점은 설정의 id에 쓸 수 없어 겹치지 않는다. */
export function askedMeanings({ items, states, common }, allStates) {
  return [
    ...states.flatMap(({ state, outcome, meaning, next }) => [
      { id: `state:${state}`, kind: "text", states: [state], text: `${OUTCOME[outcome]} 상태. ${meaning}` },
      ...(next ? [{ id: `state:${state}:next`, kind: "action", states: [state], text: `사용자의 다음 행동: ${next}` }] : []),
    ]),
    ...byId(items.filter(item => item.class === "meaning")).map(({ id, kind, states: at, text }) => ({ id, kind, states: at, text })),
    // 문구를 바꿔도 된다는 것이지 빼도 된다는 뜻이 아니다.
    ...byId(items.filter(item => item.class === "flexible")).map(({ id, kind, states: at, text }) => ({ id, kind, states: at, text: `${JSON.stringify(text)}와 같은 역할. 표현은 달라도 된다.` })),
    ...(common.status === "in_material" ? [{ id: "common:material", kind: "text", states: allStates, text: "자료에 있는 화면 공통 하단의 링크와 고지 전부. 하나라도 없으면 missing이다." }] : []),
  ];
}

const open = (key, area, reason) => ({ id: "content", status: "NOTICE", area, reason, evidence: [], key, fixable: false, carry: true });
/** 시안을 고쳐서 풀리지 않는 것. 제품이 정하거나 설정에 적어야 한다. */
export const contentDefects = ({ items, common }) => [
  ...byId(items.filter(item => item.class === "decision")).map(({ id, text, states }) => open(`decision|${id}`, "제품 결정 필요", `상태 ${states.join(", ")}의 "${text}": 문구를 제품이 아직 정하지 않음`)),
  ...(common.status === "not_given" ? [open("content|common", "공통 안내 확인 안 됨", "등록한 파일에 화면 공통 하단이 있으나 계약(commonNotices)에 없고 그 내용도 AI에게 준 자료에 다 있지 않아, 시안에서 빠졌는지 확인하지 못함")] : []),
];
/** 원문이 그 상태의 뜻과 어긋난다는 답, 또는 원문 그대로 둘 문구를 요청이 바꾸라고 한 것. */
export const decisionDefect = ({ id, text, states }, why) => open(`decision|${id}`, "제품 결정 필요", `상태 ${states.join(", ")}의 "${text}": ${why}`);

/** 제작, 수정, 평가가 똑같이 받는 계약. 원문을 요구한 것도 상태의 뜻도 없으면 빈 글이다. */
export function contractBlock({ items = [], states = [], common } = {}) {
  if (items.length === 0 && states.length === 0) return "";
  const used = new Set(items.map(item => item.class)), rule = {
    exact: "글자를 바꾸지 않고 그대로 둔다. 법적 고지, 권한, 개인정보, 보안 안내다.",
    meaning: "표현은 바꿔도 된다. 무엇이 일어났는지, 결과와 그 영향, 할 수 있는 행동은 그대로 전한다.",
    flexible: "더 나은 문구로 바꿔도 된다. 빼지는 않는다. 같은 역할의 문구나 조작이 남아야 한다.",
    decision: "제품이 정하지 않은 문구다. 원문을 두고 새 뜻을 만들지 않는다.",
    null: "원문을 쓴다. 원문이 아래에 적힌 상태의 뜻과 어긋날 때만 그 상태에서 뜻에 맞는 문구를 쓴다. 이 경우는 제품이 정할 일로 남는다.",
  };
  return ["<콘텐츠 계약>", "분류와 상태의 뜻은 제품이 정했다. 제작 AI의 말이나 화면의 표시로 바뀌지 않는다.",
    ...Object.keys(rule).filter(name => used.has(name === "null" ? null : name)).map(name => `- ${CLASS_LABEL[name]}: ${rule[name]}`),
    ...(states.length > 0 ? ["상태의 뜻", ...states.map(({ state, outcome, meaning, next }) => `- ${state}: ${OUTCOME[outcome]}. ${meaning}${next ? ` 다음 행동: ${next}` : ""}`)] : []),
    ...(items.length > 0 ? ["항목", ...byId(items).map(({ id, class: name, kind, states: at, text }) => `- ${id} [${CLASS_LABEL[name]}, ${kind === "action" ? "조작" : "문구"}, ${at.join("·")}] ${JSON.stringify(text)}`)] : []),
    ...(common?.omitted.length > 0 ? [`일부러 뺀 공통 안내: ${common.omitted.map(item => `${item.id === "*" ? "전부" : item.id}(${item.reason})`).join(", ")}`] : []),
    "</콘텐츠 계약>"].join("\n");
}

/** 실행 기록에 남기는 계약. 원문 대신 해시만 적는다. */
export const contractRecord = (content, allStates) => ({
  items: byId(content.items).map(({ id, class: name, kind, states, text, origin }) => ({ id, class: name, kind, states, origin, text_sha256: sha256(text) })),
  states: content.states.map(({ state, outcome }) => ({ state, outcome })), common: content.common,
  asked: askedMeanings(content, allStates).map(({ id, kind, states }) => ({ id, kind, states })), open: contentDefects(content).map(item => item.key),
});

/** 수정 앞뒤로 달라진 보이는 글을 상태마다 줄 단위로 모은다. 길면 줄이고 줄인 수를 적는다. */
export function textChanges(before, after, max = 24) {
  const lines = screen => screen.text.split("\n").map(line => line.trim()).filter(Boolean), rows = [];
  for (const [view, now] of Object.entries(after)) {
    const old = before[view];
    if (!old || rows.some(row => row.state === now.state)) continue;
    const [a, b] = [lines(old), lines(now)], gone = a.filter(line => !b.includes(line)), added = b.filter(line => !a.includes(line));
    if (gone.length + added.length > 0) rows.push({ state: now.state, 사라짐: gone.slice(0, max).map(line => line.slice(0, 200)), 생김: added.slice(0, max).map(line => line.slice(0, 200)), 줄임: Math.max(0, gone.length - max) + Math.max(0, added.length - max) });
  }
  return rows;
}
