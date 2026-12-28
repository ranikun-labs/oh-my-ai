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
// 등록한 파일에 화면 공통 하단이 있을 수 있다는 표시. 카드나 대화상자의 아래쪽 부품은 공통 하단이 아니다.
const FOOTER = /<footer\b|role=["']contentinfo["']|<(?=[A-Z])(?!\w*(?:Card|Dialog|Modal|Table|Sheet|Drawer)Footer\b)\w*Footer\b/;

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

const DATA_KIND = { text: "이름·문구", number: "숫자", amount: "금액", date: "날짜" };
/** 줄이거나 가리면 뜻이 바뀌는 값. */
export const mustShowWhole = kind => kind !== "text";
// 설정에 실제 사람의 값이 들어오지 않게 하는 최소한의 확인이다. 이름, 주소, 붙여 쓴 계좌·카드 번호는 가려내지 못한다. 끝자리 0000은 지어낸 값으로 본다.
const SEP = "[\\s.\\-()·]*", END = "(?!0000)\\d{4}(?!\\d)", PHONE = "(?<!\\d)(?:\\+82[\\s.\\-()]*0?|0)";
const REAL_VALUE = [
  /@(?!example\.)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/u,
  new RegExp(`${PHONE}1[016789]${SEP}\\d{3,4}${SEP}${END}`), new RegExp(`${PHONE}(?:2|[3-6][1-5]|70|50\\d)${SEP}\\d{3,4}${SEP}${END}`),
  /(?<!\d)\d{6}-[1-8]\d{6}(?!\d)/, /(?<!\d)\d{4}([\s.-])\d{4}\1\d{4}\1(?!0000)\d{4}(?!\d)/,
];
// 세 묶음 이상을 줄표로 이은 10~14자리. 날짜(8자리)와 쉼표로 나눈 금액은 걸리지 않는다.
const looksAccount = value => (value.match(/(?<![\d-])\d{2,6}(?:-\d{2,8}){2,3}(?![\d-])/g) ?? []).some(text => { const digits = text.replace(/-/g, ""); return digits.length >= 10 && digits.length <= 14 && !digits.endsWith("0000"); });
const looksReal = ({ kind, long }) => REAL_VALUE.some(rule => rule.test(long)) || (["text", "number"].includes(kind) && looksAccount(long));
/** 제품에 있는 데이터 칸(선택). 칸 이름이 원본에 있는지는 부른 쪽이 확인한다. */
export function readDataFields(screen) {
  const listed = screen.dataFields ?? [];
  if (!Array.isArray(listed) || listed.length > 12) block("dataFields는 12개까지의 목록이어야 합니다.");
  return listed.map((item, index) => {
    if (!isObject(item) || !filled(item.field) || !Object.hasOwn(DATA_KIND, item.kind) || !filled(item.long) || item.long.length > 200 || ![undefined, true, false].includes(item.optional) || (item.states !== undefined && !(Array.isArray(item.states) && item.states.length > 0 && item.states.every(state => screen.states.includes(state)))) || listed.findIndex(row => row?.field === item.field) !== index) block(`dataFields에는 겹치지 않는 field(원본에 적힌 칸 이름), kind(${Object.keys(DATA_KIND).join("|")}), long(있을 법한 가장 긴 값, 200자까지), source와 선택으로 optional(비울 수 있음), states(칸이 보이는 상태)가 필요합니다.`);
    if (looksReal(item)) block(`dataFields ${item.field}: 실제 연락처, 주민등록번호, 카드·계좌 번호로 보이는 값은 쓸 수 없습니다. 지어낸 값(example.com, 끝자리 0000)을 쓰세요.`);
    return { field: item.field, kind: item.kind, long: item.long, optional: item.optional === true, states: item.states ?? null };
  });
}

/** 칸 이름이 원본에 한 낱말로 있는지. 다른 낱말의 일부는 인정하지 않는다. */
export const hasField = (source, field) => new RegExp(`(?<![\\p{L}\\p{N}_$])${field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_$])`, "u").test(source);

/** 나쁜 값 검증에서 실제로 볼 것과, 계약에 없어 보지 않는 것. 상태는 있는 것만 쓰고 새로 만들지 않는다. */
export function dataPlan(fields, states, allStates) {
  const stateOf = (outcome, name) => states.find(item => item.outcome === outcome)?.state ?? allStates.find(state => state === name) ?? null;
  const known = [["0건", stateOf("empty", "empty")], ["불러오는 중", stateOf("progress", "loading")], ["오류", stateOf("failure", "error")]];
  const cases = fields.length === 0 ? [] : ["long", ...(fields.some(item => item.optional) ? ["empty"] : [])];
  return { cases, states: known.filter(([, state]) => state).map(([label, state]) => ({ label, state })), notChecked: [...(cases.includes("empty") ? [] : ["빈 값"]), ...known.filter(([, state]) => !state).map(([label]) => label)] };
}

export function dataBlock(fields = []) {
  if (fields.length === 0) return "";
  const empty = fields.some(item => item.optional);
  return ["<나쁜 값>", `주소의 data 값(예: #state=default&mode=light&data=long)이 있으면 첫 번째 상태를 아래 값으로 그리고 <html data-values>에 그 이름을 적는다. hashchange도 처리한다. data가 없으면 평소 값으로 그리고 data-values를 지운다. 실행기가 이 화면도 잰다.`,
    "- data=long: 칸마다 long의 값을 한 글자도 바꾸지 않고 넣는다. 나머지는 평소 화면과 같다.",
    ...(empty ? ["- data=empty: 비울 수 있는 칸을 비운다. undefined나 null, 빈 괄호, 값 없는 이름표가 보이지 않게 한다. 제품 자료에 없는 안내나 기능을 만들어 채우지 않는다."] : []),
    "- 숫자·금액·날짜는 줄이거나 반올림하거나 말줄임하지 않는다. 이름이나 문구를 줄여 보이면, 제품에 이미 있는 방법으로 전체를 볼 수 있어야 한다.",
    ...fields.map(({ field, kind, long, optional }) => `- ${JSON.stringify({ 칸: field, 종류: DATA_KIND[kind], long, "비울 수 있음": optional }).replace(/</g, "\\u003c")}`), "</나쁜 값>"].join("\n");
}

/** 여러 화면을 감싸는 안내(하단 링크, 고지)를 이 화면의 모든 상태에 요구한다. 일부러 뺀 것은 이유가 있어야 한다. */
export function commonItems(product, screen) {
  const listed = product.commonNotices ?? [], left = screen.commonOmitted ?? [];
  if (!Array.isArray(listed) || !Array.isArray(left)) block("commonNotices와 commonOmitted는 목록이어야 합니다.");
  for (const item of left) if (!isObject(item) || !filled(item.reason) || !(item.id === "*" || listed.some(row => row?.id === item.id))) block("commonOmitted에는 commonNotices에 있는 id(전부면 *)와 뺀 이유(reason)가 필요합니다.");
  const all = left.some(item => item.id === "*"), kept = listed.filter(item => !all && !left.some(row => row.id === item?.id));
  return { items: kept.flatMap(item => screen.states.map(state => ({ class: "exact", ...item, state }))), omitted: left.map(({ id, reason }) => ({ id, reason })), all };
}

/** texts는 등록한 파일 전체다. 공통 하단이 있을 수 있다는 신호만 보고, 내용이 다 있는지는 짐작하지 않는다. 무엇을 지킬지는 사람이 계약에 적는다. */
export function commonStatus({ items, omitted, all }, texts) {
  if (items.length > 0) return "contract";
  if (all || omitted.length > 0) return "omitted";
  return texts.some(text => FOOTER.test(text)) ? "undeclared" : "unknown";
}

const byId = items => [...new Set(items.map(item => item.id))].map(id => { const rows = items.filter(item => item.id === id); return { ...rows[0], states: rows.map(item => item.state) }; });

/** 원문 일치로는 알 수 없어 평가 AI가 하나씩 답할 것. 쌍점은 설정의 id에 쓸 수 없어 겹치지 않는다. */
export function askedMeanings({ items, states }) {
  return [
    ...states.flatMap(({ state, outcome, meaning, next }) => [
      { id: `state:${state}`, kind: "text", states: [state], text: `${OUTCOME[outcome]} 상태. ${meaning}` },
      ...(next ? [{ id: `state:${state}:next`, kind: "action", states: [state], text: `사용자의 다음 행동: ${next}` }] : []),
    ]),
    ...byId(items.filter(item => item.class === "meaning")).map(({ id, kind, states: at, text }) => ({ id, kind, states: at, text })),
    // 문구를 바꿔도 된다는 것이지 빼도 된다는 뜻이 아니다.
    ...byId(items.filter(item => item.class === "flexible")).map(({ id, kind, states: at, text }) => ({ id, kind, states: at, text: `${JSON.stringify(text)}와 같은 역할. 표현은 달라도 된다.` })),
  ];
}

const open = (key, area, reason) => ({ id: "content", status: "NOTICE", area, reason, evidence: [], key, fixable: false, carry: true });
/** 시안을 고쳐서 풀리지 않는 것. 제품이 정하거나 설정에 적어야 한다. */
export const contentDefects = ({ items, common }) => [
  ...byId(items.filter(item => item.class === "decision")).map(({ id, text, states }) => open(`decision|${id}`, "제품 결정 필요", `상태 ${states.join(", ")}의 "${text}": 문구를 제품이 아직 정하지 않음`)),
  ...(common.status === "undeclared" ? [open("content|common", "공통 안내 확인 안 됨", "등록한 파일에 화면 공통 하단이 있는 것으로 보이나 계약에 없어, 시안에서 빠졌는지 확인하지 못함. 지킬 안내를 제품 commonNotices에 적거나, 일부러 뺐으면 화면 commonOmitted에 이유를 적는다")] : []),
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
    ...(items.length > 0 ? ["항목", ...byId(items).map(({ id, class: name, kind, states: at, text, href, role }) => `- ${id} [${CLASS_LABEL[name]}, ${kind === "action" ? "조작" : "문구"}, ${at.join("·")}] ${JSON.stringify(text)}${href !== undefined ? ` (기대 목적지: ${href})` : ""}${role === "title" ? " (이 상태 화면의 제목)" : ""}`)] : []),
    ...(common?.omitted.length > 0 ? [`일부러 뺀 공통 안내: ${common.omitted.map(item => `${item.id === "*" ? "전부" : item.id}(${item.reason})`).join(", ")}`] : []),
    "</콘텐츠 계약>"].join("\n");
}

/** 실행 기록에 남기는 계약. 원문 대신 해시만 적는다. */
export const contractRecord = content => ({
  items: byId(content.items).map(({ id, class: name, kind, states, text, origin }) => ({ id, class: name, kind, states, origin, text_sha256: sha256(text) })),
  states: content.states.map(({ state, outcome }) => ({ state, outcome })), common: content.common,
  asked: askedMeanings(content).map(({ id, kind, states }) => ({ id, kind, states })), open: contentDefects(content).map(item => item.key),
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
