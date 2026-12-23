// 디자인 전용: 제작 AI가 적은 근거(claims.json)를 넣어 준 자료·요청문·화면 글자와 대조한다. 범용 후보: 인용 대조.
// 코드가 틀렸다고 확정하는 것은 "넣어 준 어디에도 없는 인용"뿐이다. 나머지는 평가 AI가 반드시 답하는 알림으로 넘긴다.
// 한계: 제작 AI가 적지 않은 추가 기능, 원문은 맞지만 결정과 관계없는 인용은 코드가 잡지 못한다. 평가 AI의 G1·G3 판정에 맡긴다.
import { PRODUCT_KINDS, sha256 } from "./context.mjs";
import { squash } from "./prompts.mjs";

const MAX_ITEMS = 50;
const BASES = ["request", "source", "proposal"];
const filled = value => typeof value === "string" && value.trim() !== "" && value.length <= 1000;
const short = value => JSON.stringify(value.replace(/\s+/g, " ").slice(0, 80));
// 굵은 글씨·코드 표시만 뺀다. 그 밖의 글자는 원문 그대로여야 한다.
const plain = value => squash(value.replace(/[*`]/g, ""));

/** 없거나 형식이 틀려도 실행을 멈추지 않는다. 대신 "적지 않음"으로 남아 평가가 직접 확인한다. */
export function parseClaims(bytes) {
  const empty = status => ({ status, additions: [], quotes: [] });
  if (!bytes) return empty("not_provided");
  let value;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { return empty("unreadable"); }
  const { additions, quotes } = value ?? {};
  const valid = Array.isArray(additions) && Array.isArray(quotes) && additions.length <= MAX_ITEMS && quotes.length <= MAX_ITEMS
    && additions.every(item => filled(item?.name) && BASES.includes(item.basis) && (item.basis !== "source" || filled(item.source)))
    && quotes.every(item => filled(item?.source) && filled(item.text));
  return valid ? { status: "provided", additions: additions.map(({ name, basis, source = "" }) => ({ name, basis, source: String(source) })), quotes: quotes.map(({ source, text }) => ({ source, text })) } : empty("unreadable");
}

const REQUEST = "요청", FACTS = "제품 사실";

/** 실제로 넣어 준 글만 원문으로 본다. 파일에 있어도 넣지 않은 구역은 AI가 읽을 수 없었다. */
export const claimSources = ({ documents, request, facts }) => [
  { label: REQUEST, text: request, product: false }, { label: FACTS, text: facts, product: true },
  ...documents.map(doc => ({ label: doc.label, text: doc.text, product: doc.kinds.some(kind => PRODUCT_KINDS.includes(kind)) })),
];
const findSource = (sources, name) => sources.find(item => item.label === name.trim())
  ?? sources.find(item => item.label.includes(":") && (name.includes(item.label) || item.label.slice(item.label.indexOf(":") + 1) === name.trim()));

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

const quoteDefect = (source, hash) => ({
  id: "claim", status: "FAIL", area: "근거 인용", evidence: [], key: `claim|${hash}`,
  reason: `원문 미확인: claims.json에 적은 ${short(source)}의 인용(${hash})이 넣어 준 자료와 요청문 어디에도 없음. 실제 원문으로 바로잡거나, 그 인용에 기댄 내용을 화면에서 뺀다`,
});

/** previous는 수정 전 판의 parseClaims 값이다. 수정하면서 목록에서만 지운 것을 찾는다. */
export function judgeClaims({ claims, previous = null, sources, screens }) {
  const notices = [];
  const ask = (code, question) => notices.push({ id: `C${notices.length + 1}`, code, question });
  const quotes = claims.quotes.map(({ source, text }) => {
    const wanted = plain(text), named = findSource(sources, source);
    const has = item => wanted.length >= 2 && plain(item.text).includes(wanted);
    const at = named && has(named) ? named : sources.find(has);
    return { source, named: named?.label ?? null, found_in: at?.label ?? null, verified: Boolean(at), text_sha256: sha256(text) };
  });
  const additions = claims.additions.map(({ name, basis, source }) => ({
    name, basis, ...(basis === "source" ? { source, source_given: findSource(sources, source)?.product === true } : {}), ...(basis === "proposal" ? { shown_as_proposal: proposalShown(name, screens) } : {}),
  }));

  if (claims.status !== "provided") ask("claims_missing", "제작 AI가 더한 기능과 근거를 적지 않았다. 현재 화면·제품 자료·요청에 없는 기능이나 데이터가 화면에 있는가?");
  quotes.forEach((item, index) => {
    if (item.verified && item.found_in !== item.named) ask("quote_source_differs", `인용 ${short(claims.quotes[index].text)}은 ${short(item.source)}에 있다고 적혔지만 실제로는 ${item.found_in}에 있다. 그 때문에 화면 내용이 제품 사실과 달라졌는가?`);
  });
  for (const item of additions) {
    if (item.source_given === false) ask("source_not_given", `추가 항목 ${short(item.name)}의 근거로 적힌 ${short(item.source)}는 넣어 준 제품 자료에 없다. 제품 자료로 확인되지 않는 내용이 사실처럼 보이는가?`);
    if (item.basis === "proposal" && item.shown_as_proposal !== true) {
      ask("proposal_not_shown", `신규 제안 ${short(item.name)}: ${item.shown_as_proposal === null ? "코드가 화면 글자에서 찾지 못했다" : "이름 옆에 제안 표시가 없는 화면이 있다"}. 이미 있는 기능처럼 보이는가?`);
    }
  }
  const asked = additions.filter(item => item.basis === "request").map(item => short(item.name));
  if (asked.length > 0) ask("request_basis", `요청에 있다고 적힌 추가 항목 ${asked.join(", ")} 중 요청문에 없는 것이 있는가?`);
  if (previous) {
    const kept = new Set([...claims.quotes.map(item => plain(item.text)), ...claims.additions.map(item => squash(item.name))]);
    const lostQuotes = previous.quotes.filter(({ text }) => !kept.has(plain(text)) && !sources.some(item => plain(item.text).includes(plain(text))));
    const lostNames = previous.additions.filter(({ name }) => !kept.has(squash(name)));
    if (lostQuotes.length > 0) ask("quote_dropped", `수정하면서 원문을 확인하지 못한 인용 ${lostQuotes.map(item => short(item.text)).join(", ")}을 목록에서 지웠다. 그 인용에 기댄 내용이 화면에 남아 있는가?`);
    if (lostNames.length > 0) ask("addition_dropped", `수정하면서 추가 항목 ${lostNames.map(item => short(item.name)).join(", ")}을 목록에서 지웠다. 화면에 그대로 남아 있는가?`);
  }
  return { status: claims.status, quotes, additions, notices, defects: quoteDefects(quotes) };
}

const quoteDefects = quotes => [...new Map(quotes.filter(item => !item.verified).map(item => [item.text_sha256, quoteDefect(item.source, item.text_sha256.slice(0, 12))])).values()];

/** 끝난 기록을 다시 볼 때: 원문은 없으므로 적힌 인용 수·해시와 남은 결함이 기록된 판정과 맞는지만 본다. */
export function claimsRecordValid({ bytes, recorded, openDefects, stepStatus }) {
  const claims = parseClaims(bytes);
  const same = claims.status === recorded.status && JSON.stringify(claims.quotes.map(item => sha256(item.text))) === JSON.stringify(recorded.quotes.map(item => item.text_sha256));
  const defects = quoteDefects(recorded.quotes);
  return same && !(defects.length > 0 && stepStatus === "PASS") && (openDefects === null || defects.every(defect => openDefects.some(item => item.key === defect.key)));
}
