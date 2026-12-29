// 디자인 전용: 제작 AI가 적은 근거(claims.json)를 넣어 준 자료·요청문·화면 글자와 대조한다. 범용 후보: 인용 대조.
// 코드가 틀렸다고 확정하는 것은 "넣어 준 어디에도 없는 인용"뿐이다. 나머지는 평가 AI가 반드시 답하는 알림으로 넘긴다.
// 한계: 제작 AI가 적지 않은 추가 기능, 원문은 맞지만 결정과 관계없는 인용은 코드가 잡지 못한다. 평가 AI의 G1·G3 판정에 맡긴다.
import { EXPERT_KIND, PRODUCT_KINDS, VOICE_KIND, sha256 } from "./context.mjs";
import { squash } from "./prompts.mjs";

const MAX_ITEMS = 200;
const BASES = ["request", "source", "proposal"];
const filled = value => typeof value === "string" && value.trim() !== "";
const short = value => JSON.stringify(value.replace(/\s+/g, " ").slice(0, 80));

// ---- 같은 문장인지: 옮겨 적을 때 생기는 모양 차이만 봐준다. 글자가 하나라도 다르면 다른 문장이다 ----

/** 인용 기호(>)·링크 주소·굵은 글씨·코드 표시·줄표 모양을 하나로 맞춘다. 부등호(> 100)와 곱셈(2*3)은 뜻이 있어 남긴다. */
const plain = (value, quoteMark = /^[ \t]*(?:>[ \t]*)+(?![=\d \t])/gm) => squash(value.replace(quoteMark, "").replace(/!?\[([^\]\n]*)\]\([^()\s]*(?:\s+"[^"\n]*")?\)/g, "$1")
  .replace(/(\d\s*)\*(?=\s*\d)/g, "$1×").replace(/[*`]/g, "").replace(/__(?=\S)([^\n]*?\S)__/g, "$1").replace(/[‐‑‒–—―]/g, "-"));

const read = new Map();
/** 줄이 끝나는 자리를 함께 기억한다. 원문에 마침표가 없는 목록 문장을 알아보는 데 쓴다. */
function readSource(text) {
  if (!read.has(text)) {
    const ends = new Set();
    let at = 0;
    for (const line of text.split("\n")) ends.add(at += plain(line).length);
    if (read.size >= 100) read.clear();
    // 원문에서는 숫자로 시작하는 인용 줄도 받아 준다. 옮긴 쪽의 줄 앞 "> 100"은 부등호로 보고 지우지 않는다.
    read.set(text, { whole: `${plain(text)}\n${plain(text, /^[ \t]*(?:>[ \t]*)+/gm)}`, lines: text.split("\n").map(line => plain(line)).join(""), ends });
  }
  return read.get(text);
}

function contains(sourceText, quote) {
  const source = readSource(sourceText);
  let wanted = plain(quote);
  const unwrap = () => { if (wanted.length > 2 && /^(["']).*\1$/.test(wanted)) wanted = wanted.slice(1, -1); };
  if (wanted.length >= 2 && source.whole.includes(wanted)) return true;
  unwrap();
  if (wanted.length >= 2 && source.whole.includes(wanted)) return true;
  if (!/[^.]\.$/.test(wanted)) return false;
  wanted = wanted.slice(0, -1);
  unwrap();
  if (wanted.length < 2) return false;
  // 마침표만 더 적은 인용은 원문에서도 거기서 문장이 끝날 때만 같다. "한다."와 "한다는 뜻이 아니다"는 다르다.
  for (let at = source.lines.indexOf(wanted); at !== -1; at = source.lines.indexOf(wanted, at + 1)) {
    const end = at + wanted.length;
    if (source.ends.has(end) || /[.!?。)|"'<]/.test(source.lines[end] ?? ".")) return true;
  }
  return false;
}

/** 없거나 형식이 틀려도 실행을 멈추지 않는다. 읽은 항목은 그대로 대조하고, 못 읽은 수(skipped)는 평가가 직접 확인한다. */
export function parseClaims(bytes) {
  const empty = status => ({ status, additions: [], quotes: [], skipped: { additions: 0, quotes: 0 } });
  if (!bytes) return empty("not_provided");
  let value;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { return empty("unreadable"); }
  if (!Array.isArray(value?.additions) && !Array.isArray(value?.quotes)) return empty("unreadable");
  const pick = (items, valid, shape) => {
    if (!Array.isArray(items)) return { kept: [], skipped: 1 };
    const kept = items.map((item, index) => ({ item, position: index + 1 })).filter(({ item }) => valid(item)).slice(0, MAX_ITEMS).map(({ item, position }) => ({ ...shape(item), position }));
    return { kept, skipped: items.length - kept.length };
  };
  const additions = pick(value.additions, item => filled(item?.name) && BASES.includes(item.basis) && (item.basis !== "source" || filled(item.source)), ({ name, basis, source }) => ({ name, basis, source: String(source ?? "") }));
  const quotes = pick(value.quotes, item => filled(item?.source) && filled(item.text), ({ source, text }) => ({ source, text }));
  return { status: "provided", additions: additions.kept, quotes: quotes.kept, skipped: { additions: additions.skipped, quotes: quotes.skipped } };
}

const REQUEST = "요청", FACTS = "제품 사실";

/** 실제로 넣어 준 글만 원문으로 본다. 파일에 있어도 넣지 않은 구역은 AI가 읽을 수 없었다. files는 작업 폴더에 파일로 준 전문 지식이고 제품 사실의 근거가 아니다. */
export const claimSources = ({ documents, request, facts, files = [] }) => [
  { label: REQUEST, text: request, product: false }, { label: FACTS, text: facts, product: true },
  ...documents.map(doc => ({ label: doc.label, text: doc.text, product: doc.kinds.some(kind => PRODUCT_KINDS.includes(kind)), textOf: doc.textOf })),
  ...files.map(file => ({ label: file.source, alias: file.name, text: file.text, product: false, textOf: wanted => (wanted(EXPERT_KIND) ? file.text : "") })),
];
const findSource = (sources, name) => sources.find(item => item.alias && name.includes(item.alias)) ?? sources.find(item => item.label === name.trim())
  ?? sources.find(item => item.label.includes(":") && (name.includes(item.label) || item.label.slice(item.label.indexOf(":") + 1) === name.trim()));

/** 구조안의 인용이 요청문(request)이나 넣어 준 자료(source)에 실제로 있는지. */
export const supportedBy = sources => (basis, quote) => sources.some(item => (item.label === REQUEST) === (basis === "request") && contains(item.text, quote));

// 자료마다 그 종류로 넣은 줄만 남긴다. 요청문과 설정의 제품 사실은 그대로 둔다.
const onlyKinds = wanted => sources => sources.map(item => (item.textOf ? { ...item, text: item.textOf(wanted) } : item)).filter(item => item.text !== "");
/** 기능·가격·보장·정책의 근거는 요청문과 제품 정본뿐이다. 디자인 규칙의 예문과 말투·용어 자료는 제품 사실이 아니다. */
export const productSources = onlyKinds(kind => PRODUCT_KINDS.includes(kind));
/** 말투의 근거는 말투·용어 자료뿐이다. */
export const voiceSources = sources => onlyKinds(kind => kind === VOICE_KIND)(sources).filter(item => item.textOf);
/** 구조안의 나머지 칸이 기댈 수 있는 자료. 말투·용어 자료로 넣은 줄만 뺀다. */
export const planSources = onlyKinds(kind => kind !== VOICE_KIND);

/** 이름이 보이는 화면마다 바로 옆에 "제안"이 있어야 표시한 것이다. 화면 글자를 받지 못했으면 null이다. */
function proposalShown(name, screens) {
  const wanted = squash(name), seen = screens.map(squash).filter(text => text.includes(wanted));
  if (seen.length === 0) return null;
  return seen.every(text => {
    for (let at = text.indexOf(wanted); at !== -1; at = text.indexOf(wanted, at + 1)) {
      if (text.slice(Math.max(0, at - 6), at).includes("제안") || text.slice(at + wanted.length, at + wanted.length + 6).includes("제안")) return true;
    }
    return false;
  });
}

// 기록(run.json)에 남는 글이라 제작 AI가 적은 문장과 자료 이름은 옮기지 않는다. 몇 번째 인용인지로 가리킨다.
const quoteDefect = ({ named, position }, hash) => ({
  id: "claim", status: "FAIL", area: "근거 인용", evidence: [], key: `claim|${hash}`,
  reason: `원문 미확인: claims.json의 ${position}번째 인용(${named ? `적힌 자료 ${named}` : "적힌 자료도 넣어 준 적 없음"})이 넣어 준 자료와 요청문 어디에도 없음. 실제 원문으로 바로잡거나, 그 인용에 기댄 내용을 화면에서 뺀다`,
});

/** previous는 수정 전 판의 parseClaims 값이다. 수정하면서 목록에서만 지운 것을 찾는다. */
export function judgeClaims({ claims, previous = null, sources, screens }) {
  const notices = [];
  const ask = (code, question) => notices.push({ id: `C${notices.length + 1}`, code, question });
  const quotes = claims.quotes.map(({ source, text, position }) => {
    const named = findSource(sources, source);
    const at = named && contains(named.text, text) ? named : sources.find(item => contains(item.text, text));
    return { position, named: named?.label ?? null, found_in: at?.label ?? null, verified: Boolean(at), text_sha256: sha256(text) };
  });
  const additions = claims.additions.map(({ name, basis, source, position }) => ({
    position, name_sha256: sha256(name), basis, ...(basis === "source" ? { source: findSource(sources, source)?.label ?? null, source_given: findSource(sources, source)?.product === true } : {}), ...(basis === "proposal" ? { shown_as_proposal: proposalShown(name, screens) } : {}),
  }));

  if (claims.status !== "provided") ask("claims_missing", "제작 AI가 더한 기능과 근거 인용을 적지 않았거나 읽을 수 없어, 근거 인용을 확인하지 못함. 현재 화면·제품 자료·요청에 없는 기능, 데이터, 사실이 화면에 있는가?");
  if (claims.skipped.quotes > 0) ask("quotes_unread", `근거 인용을 확인하지 못함: 제작 AI가 적은 인용 중 ${claims.skipped.quotes}개를 코드가 읽지 못했다. 제품 자료나 요청으로 확인되지 않는 사실이 화면에 있는가?`);
  if (claims.skipped.additions > 0) ask("additions_unread", `제작 AI가 적은 추가 항목 중 ${claims.skipped.additions}개를 코드가 읽지 못했다. 현재 화면·제품 자료·요청에 없는 기능이나 데이터가 화면에 있는가?`);
  quotes.forEach((item, index) => {
    if (item.verified && item.found_in !== item.named) ask("quote_source_differs", `인용 ${short(claims.quotes[index].text)}은 ${short(claims.quotes[index].source)}에 있다고 적혔지만 실제로는 ${item.found_in}에 있다. 그 때문에 화면 내용이 제품 사실과 달라졌는가?`);
  });
  additions.forEach((item, index) => {
    const { name, source } = claims.additions[index];
    if (item.source_given === false) ask("source_not_given", `추가 항목 ${short(name)}의 근거로 적힌 ${short(source)}는 넣어 준 제품 자료에 없다. 제품 자료로 확인되지 않는 내용이 사실처럼 보이는가?`);
    if (item.basis === "proposal" && item.shown_as_proposal !== true) {
      ask("proposal_not_shown", `신규 제안 ${short(name)}: ${item.shown_as_proposal === null ? "코드가 화면 글자에서 찾지 못했다" : "이름 옆에 제안 표시가 없는 화면이 있다"}. 이미 있는 기능처럼 보이는가?`);
    }
  });
  const asked = claims.additions.filter(item => item.basis === "request").map(item => short(item.name));
  if (asked.length > 0) ask("request_basis", `요청에 있다고 적힌 추가 항목 ${asked.join(", ")} 중 요청문에 없는 것이 있는가?`);
  if (previous) {
    const kept = new Set([...claims.quotes.map(item => plain(item.text)), ...claims.additions.map(item => squash(item.name))]);
    const lostQuotes = previous.quotes.filter(({ text }) => !kept.has(plain(text)) && !sources.some(item => contains(item.text, text)));
    const lostNames = previous.additions.filter(({ name }) => !kept.has(squash(name)));
    if (lostQuotes.length > 0) ask("quote_dropped", `수정하면서 원문을 확인하지 못한 인용 ${lostQuotes.map(item => short(item.text)).join(", ")}을 목록에서 지웠다. 그 인용에 기댄 내용이 화면에 남아 있는가?`);
    if (lostNames.length > 0) ask("addition_dropped", `수정하면서 추가 항목 ${lostNames.map(item => short(item.name)).join(", ")}을 목록에서 지웠다. 화면에 그대로 남아 있는가?`);
  }
  return { status: claims.status, skipped: claims.skipped, quotes, additions, notices, defects: quoteDefects(quotes) };
}

const quoteDefects = quotes => [...new Map(quotes.filter(item => !item.verified).map(item => [item.text_sha256, quoteDefect(item, item.text_sha256.slice(0, 12))])).values()];

/** 끝난 기록을 다시 볼 때: 원문은 없으므로 적힌 인용 수·해시와 남은 결함이 기록된 판정과 맞는지만 본다. openDefects가 null이면 남은 결함은 보지 않는다. */
export function claimsRecordValid({ bytes, recorded, openDefects, stepStatus }) {
  const claims = parseClaims(bytes);
  const same = claims.status === recorded.status && JSON.stringify(claims.skipped) === JSON.stringify(recorded.skipped) && JSON.stringify(claims.quotes.map(item => sha256(item.text))) === JSON.stringify(recorded.quotes.map(item => item.text_sha256));
  const defects = quoteDefects(recorded.quotes);
  return same && !(defects.length > 0 && stepStatus === "PASS") && (openDefects === null || defects.every(defect => openDefects.some(item => item.key === defect.key)));
}
