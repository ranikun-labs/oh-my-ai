// 디자인 전용: 이 실행이 반드시 내야 하는 파일, 요청 글과 제작 AI의 말이 가리키는 다른 결과물, 받지 않은 파일.
// 글을 읽은 결과는 남은 결함을 더할 수만 있다. 완료로 올리거나 다른 결함을 지우는 데 쓰지 않는다.
import fs from "node:fs";
import path from "node:path";
import { BlockedError } from "./context.mjs";

export const MOCKUP = "index.html";
/** 작업 폴더에서 실행기가 읽는 파일. 나머지는 받지 않는다. */
const ACCEPTED = [MOCKUP, "claims.json", "exceptions.json"];
const MAX_LISTED = 20;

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
const ORDER = new RegExp(`(?:${KIND})(?:\\s*${PART})*\\s*(?:(?:을|를|도|만|은|는|으로|로)\\s*)?(?:(?!없이|\\S*게\\s)(?!\\S+[을를]\\s)\\S+\\s+){0,3}?(?:새로\\s*)?(?:${MAKE})${NOT_WANTED}`, "i");
const ASK = new RegExp(`(?:${KIND})(?:\\s*${PART})*\\s*(?:을|를|도|만|이|가)?\\s*(?:주세요|줘|부탁|필요)`, "i");
const ENGLISH = new RegExp(`\\b(?:create|make|design|generate|draw|export|produce|deliver)\\s+(?:\\w+\\s+){0,4}?(?:${KIND})`, "i");
const clauses = text => text.split(/[.!?;\n]+(?:\s|$)|\n+|(?<=[가-힣]고)(?<!로고|광고)\s+(?!싶)|그리고/).map(part => part.trim()).filter(Boolean);

/** 요청이 화면 시안이 아닌 결과물도 달라고 하는지. 요청 원문은 남기지 않고 정해 둔 종류 이름만 돌려준다. */
export function otherOutputs(request) {
  const found = new Set();
  for (const clause of clauses(request)) {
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
export const requestDefects = kinds => kinds.map(kind => defect(`request|${kind}`, "요청한 산출물", `요청이 ${kind}도 달라고 한 것으로 읽힘. 이 실행기는 화면 시안(${MOCKUP})만 만들어 전달하지 않음`));
