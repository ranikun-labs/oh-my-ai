// 디자인 전용: 이 실행이 반드시 내야 하는 파일, 요청 글과 제작 AI의 말이 가리키는 다른 결과물, 받지 않은 파일.
// 글을 읽은 결과는 남은 결함을 더할 수만 있다. 완료로 올리거나 다른 결함을 지우는 데 쓰지 않는다.
import fs from "node:fs";
import path from "node:path";
import { BlockedError } from "./context.mjs";

export const MOCKUP = "index.html";
/** 작업 폴더에서 실행기가 읽는 파일. 나머지는 받지 않는다. */
const ACCEPTED = [MOCKUP, "claims.json", "exceptions.json"];
const MAX_LISTED = 20;
/** 평가 AI에게 항상 묻는 "요청 전체"의 id */
export const WHOLE = "request";

/** 시작할 때 고정하는 필수 산출물. 선언이 없으면 화면 시안 하나다. 만들 수 없는 파일은 돈을 쓰기 전에 멈춘다. */
export function requiredDeliverables(declared = []) {
  if (!Array.isArray(declared) || !declared.every(name => typeof name === "string" && /^[^\s/\\][^/\\]{0,119}$/.test(name))) {
    throw new BlockedError("deliverable_invalid", "필수 산출물은 폴더 없는 파일 이름이어야 합니다.");
  }
  const unsupported = declared.filter(name => name !== MOCKUP);
  if (unsupported.length > 0) throw new BlockedError("deliverable_unsupported", `이 실행기가 만들 수 없는 산출물입니다: ${unsupported.join(", ")}. 화면 시안(${MOCKUP})만 만듭니다.`);
  return [MOCKUP];
}

// ---- 요청 글: 화면이 아닌 결과물을 달라는 말 ----

const FILE_TYPE = "svg|png|jpe?g|webp|gif|ico|icns|pdf|psd|glb|gltf|obj|stl|fbx|mp4|webm|zip";
const KINDS = [
  ["앱 아이콘", "앱\\s*아이콘|app\\s*icons?"], ["파비콘", "파비콘|favicons?"], ["아이콘", "아이콘|icons?"], ["로고", "로고|logos?"],
  ["3D 결과물", "3d\\s*(?:모델|렌더링|렌더|파일|오브젝트|에셋|그래픽|그림|이미지|models?|renders?)|삼차원\\s*모델"],
  ["그림", "일러스트(?:레이션)?|그림|이미지|그래픽|illustrations?|images?"], ["영상", "영상|동영상|videos?"],
  ["그래픽 파일", `(?<![a-z0-9])(?:${FILE_TYPE})(?![a-z0-9])`],
];
const KIND = KINDS.map(([, words]) => words).join("|");
// 결과물 뒤에 붙어도 여전히 그 결과물을 가리키는 말(크기, 개수, 파일, 보정본 등)
const PART = `(?:${KIND}|파일|원본|보정본|에셋|세트|후보|버전|디자인|시안|\\d+\\s*(?:[x×*]\\s*\\d+)?\\s*(?:px|픽셀|개|장|종|가지)?|용|와|과|및|랑|하고|[,·+/])`;
const MAKE = "만들|제작|생성|그려|그리|뽑|내보내|출력|변환|디자인해|납품|추출";
// "화면에", "빈 상태의", "탭 아이콘"처럼 화면 안의 요소를 말하는 절. 이런 그림은 시안 안에 그릴 수 있다.
const IN_SCREEN = new RegExp(`(?:화면|페이지|상태|목록|헤더|머리말|카드|버튼|메뉴|탭|영역|자리|블록|배너|모달|시트|구역|안내|제목|단계|안|속|위|옆|아래|상단|하단)(?:에|의|에서|에는|에도|마다|\\s*안에|\\s*속에)?(?:\\s*(?:쓸|쓰는|들어갈|들어가는|넣을|보일|보이는|놓을|둘))?(?:\\s+\\S{1,8})?\\s+(?:${KIND})|\\b(?:in|on|inside)\\s+the\\s+\\w*\\s*(?:screen|page|header|list|card|menu)`, "i");
// 화면을 말하더라도 따로 받을 파일을 달라는 말
const SEPARATE = new RegExp(`(?:별도|따로|독립)[^.]{0,20}(?:${KIND})|(?:${KIND})[^.]{0,12}(?:파일(?:로|도|을|만)?|별도|따로)[^.]{0,12}(?:${MAKE}|주세요|줘|필요)|\\bexport\\b`, "i");
// "만들지 마세요"와 "내보내기 버튼"은 달라는 말이 아니다.
const NOT_WANTED = `(?!\\S*지\\s*(?:마|말|않)|기(?![가-힣]*\\s*해))`;
// "별도 이미지 없이", "아이콘을 만들 필요가 없다"처럼 빼 달라는 말은 먼저 지운다.
const REFUSED = new RegExp(`(?:별도의?|따로|새)?\\s*(?:${KIND})[^.\\n]{0,12}?(?:없이|말고|빼고|필요\\S*\\s*없\\S*|(?:${MAKE})\\S*지\\s*(?:마|말|않)\\S*)`, "gi");
/** 파일 형식 이름을 달라는 말은 화면 이야기가 섞여 있어도 분명하다. SVG는 화면 안에 그릴 수 있어 화면의 자리를 말하면 여기서 정하지 않는다. */
const FORMAT = `파비콘|favicons?|(?<![a-z0-9])(?:${FILE_TYPE})(?![a-z0-9])`;
const FORMAT_ORDER = new RegExp(`(?:${FORMAT})(?:\\s*${PART})*\\s*(?:(?:을|를|도|만|으로|로)\\s*)?(?:(?:따로|같이|함께|새로)\\s*)?(?:${MAKE}|전달|추가|첨부|보내|주세요|줘|부탁|필요)${NOT_WANTED}`, "i");
const INLINE = /안에|넣어|인라인|inline/i;
const ORDER = new RegExp(`(?:${KIND})(?:\\s*${PART})*\\s*(?:(?:을|를|도|만|은|는|으로|로)\\s*)?(?:(?!없이|\\S*게\\s)(?!\\S+[을를]\\s)\\S+\\s+){0,3}?(?:새로\\s*)?(?:${MAKE})${NOT_WANTED}`, "i");
const ASK = new RegExp(`(?:${KIND})(?:\\s*${PART})*\\s*(?:을|를|도|만|이|가)?\\s*(?:주세요|줘|부탁|필요)`, "i");
const ENGLISH = new RegExp(`\\b(?:create|make|design|generate|draw|export|produce|deliver)\\s+(?:\\w+\\s+){0,4}?(?:${KIND})`, "i");
const clauses = text => text.split(/[.!?;\n]+(?:\s|$)|\n+|(?<=[가-힣]고)(?<!로고|광고)\s+(?!싶)|그리고/).map(part => part.trim()).filter(Boolean);

/** 요청에 나온 그래픽 낱말의 종류. 화면 안의 요소를 말했는지는 코드가 정하지 않고 평가 AI에게 하나씩 묻는다. */
const WORDS = [...KINDS, ["3D 결과물", "3d|삼차원"], ["배너", "배너|banners?"], ["캐릭터", "캐릭터|characters?"]];
export function outputWords(request) {
  let rest = request;
  // "앱 아이콘"을 "아이콘"으로 한 번 더 묻지 않게 찾은 말은 지우고 다음 종류를 본다.
  return [...new Set(WORDS.flatMap(([kind, words]) => { const before = rest; rest = rest.replace(new RegExp(words, "gi"), " "); return rest === before ? [] : [kind]; }))];
}
/** 인용한 구절에 그 낱말이 실제로 들어 있는지 */
export const mentions = (kind, quote) => WORDS.some(([name, words]) => name === kind && new RegExp(words, "i").test(quote));

/**
 * 평가 답과 상관없이 요청이 화면 시안이 아닌 결과물도 달라고 한 것이 분명한지. 여기서 놓친 것은 평가 AI의 필수 답이 맡는다.
 * 요청 원문은 남기지 않고 정해 둔 종류 이름만 돌려준다.
 */
export function otherOutputs(request) {
  const found = new Set();
  for (const clause of clauses(request.replace(REFUSED, " "))) {
    const format = INLINE.test(clause) || (/svg/i.test(clause) && IN_SCREEN.test(clause)) ? null : clause.match(FORMAT_ORDER)?.[0];
    if (format) { found.add(KINDS.find(([, words]) => new RegExp(words, "i").test(clause))[0]); continue; }
    const separate = SEPARATE.test(clause) && !/지\s*(?:마|말|않)/.test(clause);
    const asked = [ORDER, ASK, ENGLISH].map(pattern => clause.match(pattern)?.[0]).find(Boolean);
    if (!separate && (!asked || IN_SCREEN.test(clause))) continue;
    const target = separate ? clause : asked;
    const kind = KINDS.find(([, words]) => new RegExp(words, "i").test(target));
    if (kind) found.add(kind[0]);
  }
  return [...found];
}

// ---- 제작 AI가 남긴 파일과 말 ----

const shown = name => name.replace(/[^\p{L}\p{N}._/ -]/gu, "?").slice(0, 80);

/** 실행기가 받지 않은 파일. 내용은 읽지 않고 이름과 크기만 남긴다. given은 실행기가 넣어 준 파일이다. */
export function droppedFiles(dir, given = []) {
  const known = new Set([...ACCEPTED, ...given]), found = [];
  const walk = base => {
    for (const entry of fs.readdirSync(path.join(dir, base), { withFileTypes: true })) {
      const name = path.posix.join(base, entry.name);
      if (entry.isDirectory()) walk(name);
      else if (!known.has(name)) found.push({ file: shown(name), bytes: entry.isFile() ? fs.lstatSync(path.join(dir, name)).size : null });
    }
  };
  walk("");
  return found.sort((a, b) => a.file.localeCompare(b.file));
}

const NAMED = new RegExp(`[\\p{L}\\p{N}_-][\\p{L}\\p{N}._-]{0,59}\\.(?:${FILE_TYPE})(?![a-z0-9])`, "giu");
/** 만들었다고 적었지만 폴더에 없는 파일. 제작 AI의 말은 이렇게 결함을 찾는 데만 쓴다. */
export function claimedButAbsent(statement, dropped) {
  const present = dropped.map(item => path.posix.basename(item.file).toLowerCase());
  return [...new Set(statement.split(/\n|[.!?](?=\s)/).filter(line => /만들었|만듦|생성|저장|제작|완성|내보냈|추가했|created|saved|exported|generated/i.test(line) && !/않|없|못/.test(line))
    .flatMap(line => line.match(NAMED) ?? []))].filter(name => !present.includes(name.toLowerCase())).slice(0, MAX_LISTED);
}

const defect = (key, area, reason) => ({ id: "deliverable", status: "NOTICE", area, reason, evidence: [], key: `deliverable|${key}`, fixable: false, carry: true });
/** 시안을 고쳐도 풀리지 않으므로 수정을 시작하지 않고, 다음 판에서도 지우지 않는다. */
export const deliverableDefects = ({ dropped = [], absent = [] }) => [
  ...dropped.slice(0, MAX_LISTED).map(item => defect(`dropped|${item.file}`, "받지 않은 파일", `${item.file}: 제작 AI가 냈지만 실행기가 받지 않아 전달되지 않음`)),
  ...(dropped.length > MAX_LISTED ? [defect("dropped|more", "받지 않은 파일", `목록 밖에 ${dropped.length - MAX_LISTED}개 더 있음`)] : []),
  ...absent.map(name => defect(`absent|${name}`, "없는 파일", `${name}: 제작 AI가 만들었다고 적었지만 파일이 없음`)),
];
/** 평가 AI에 줄 때 제작 AI가 지은 파일 이름 대신 확장자와 개수만 적는다. 이름에 "검수 통과" 같은 말을 넣을 수 있다. 원래 이름은 기록에 남는다. */
export function withoutFileNames(defects) {
  const named = defects.filter(item => item.id === "deliverable" && /^deliverable\|(?:dropped|absent)\|/.test(item.key) && item.key !== "deliverable|dropped|more"), counts = new Map();
  for (const item of named) {
    const file = item.key.split("|").slice(2).join("|"), type = file.match(new RegExp(`\\.(${FILE_TYPE})$`, "i"))?.[1].toLowerCase() ?? "그 밖의 형식";
    counts.set(`${item.area}\0${type}`, (counts.get(`${item.area}\0${type}`) ?? 0) + 1);
  }
  return [...defects.filter(item => !named.includes(item)), ...[...counts].map(([key, count]) => ({ id: "deliverable", area: key.split("\0")[0], reason: `${key.split("\0")[1]} ${count}개` }))];
}
/**
 * 물은 id마다 답 하나로 모은다. 답이 여럿이면 나쁜 쪽을 쓰고, 이유 없는 "아니다"와 빠진 답은 "답하지 않음"이다.
 * 평가를 다시 부르지 않는다. 시안 평가는 쓸 수 있고, 답하지 않은 것은 남은 결함으로 전달한다.
 */
export const collectAnswers = (outputs, words, earlier = []) => [WHOLE, ...words].map(id => {
  const rows = outputs.filter(row => row.id === id && (row.verdict !== "none" || row.reason.trim() !== ""));
  const worst = ["separate", "unknown", "none"].map(verdict => rows.find(row => row.verdict === verdict)).find(Boolean);
  const kept = worst?.verdict === "separate" ? undefined : earlier.find(row => row.id === id);
  return kept ? { ...kept, from_attempt: 1 } : { id, verdict: worst?.verdict ?? "unanswered", quote: worst?.quote ?? "" };
});
/** 형식이 틀려 버린 답이라도 "따로 바란다"고 했으면 다시 물은 답이 지우지 못한다. */
export const separateAnswers = (output, words) => (Array.isArray(output?.outputs) ? output.outputs : [])
  .filter(row => row?.verdict === "separate" && typeof row.quote === "string" && [WHOLE, ...words].includes(row.id)).map(({ id, quote }) => ({ id, verdict: "separate", quote }));
/** 요청에 별도 결과물이 없다고 확인된 실행인지. 코드가 찾은 것이 없고 모든 답이 "아니다"여야 한다. */
export const noOtherOutputs = (answers, found) => Array.isArray(answers) && answers.length > 0 && Array.isArray(found) && found.length === 0 && answers.every(item => item.verdict === "none" && item.verified);

/** 평가 AI의 답 가운데 "별도 결과물이 아님"이 확인되지 않은 것. 코드가 이미 찾은 종류는 다시 적지 않는다. */
export const answerDefects = (answers, found) => answers.filter(item => !(item.verdict === "none" && item.verified) && !found.includes(item.id) && !(item.id === WHOLE && (found.length > 0 || answers.some(other => other.id !== WHOLE && other.verdict === "separate"))))
  .map(({ id, verdict }) => defect(`answer|${id}`, "요청한 산출물", `${id === WHOLE ? "요청" : `요청의 "${id}"`}: ${verdict === "separate" ? `화면 시안 말고 따로 받을 결과물을 바란다고 평가 AI가 답함. 이 실행기는 ${MOCKUP}만 전달함` : verdict === "unanswered" ? "따로 받을 결과물을 바라는지 확인하지 못함(평가 AI가 답하지 않음)" : verdict === "unknown" ? "따로 받을 결과물을 바라는지 평가 AI가 알 수 없다고 답함" : "평가 AI가 별도 결과물이 아니라고 했으나 인용한 말을 요청문에서 확인하지 못함"}`));
export const requestDefects = kinds => kinds.map(kind => defect(`request|${kind}`, "요청한 산출물", `요청이 ${kind}도 달라고 한 것으로 읽힘. 이 실행기는 화면 시안(${MOCKUP})만 만들어 전달하지 않음`));
