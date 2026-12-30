// RPL-541 외부 전송 검사: AI 검수 요청으로 외부에 나가는 모든 내용(patch·PR 제목·본문, 앞으로 추가될 관련 코드·계약)을 보내기 전에 검사한다. 검사에 걸리거나 판정 불가면 유료 호출 전에 막는다(호출 0회).
// 방식(문법을 해석하지 않는다): 비밀값 이름이 있는 줄에서 이름 뒤쪽을 따옴표·공백·구분 기호로 나눈 조각을 본다. 조각 하나라도 실제 값처럼 보이면 막는다.
// - 줄 머리 모양(목록·주석·export·ENV), 타입 표기, 구분자 종류는 판정에 쓰지 않는다.
// - 설정 파일(확장자를 모르는 파일과 PR 제목·본문 포함)은 따옴표 없는 조각도 본다. 코드 파일(kt·java·ts·js·py·go 등)은 따옴표 안 값만 본다. 코드 파일의 주석 줄은 설정 파일처럼 본다.
// - 값 전체가 참조인 부분(${{…}}, ${VAR}, ${VAR:-}, ${VAR:?…}, $VAR, {{…}})은 먼저 지운다. ${VAR:V}·${VAR:-V} 는 V 를 남긴다.
// - 이름 줄에 값이 없으면 뒤 5줄의 value·default·블록 스칼라 줄에 같은 판정을 적용한다.
// - 형식 규칙(가)은 이름과 무관하게 항상 적용한다. 형식 규칙은 이 파일 한 곳에 둔다(응답 가림과 공유).
// - 패턴 검사만으로 모든 민감정보가 안전하다고 간주하지 않는다(알려진 한계는 PR 본문에 적는다). 이 모듈은 다른 모듈을 import 하지 않는다.

const CONTROL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;
const INVISIBLE = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const LABEL_MAX = 120;
const UNKNOWN_PATH = "입력";
const KIND_ASSIGN = "비밀번호·토큰 값 할당";
const KIND_PATH = "비공개 자료 파일";
const PENDING_LIMIT = 5;

// 값 전체가 참조인 부분만 지운다(조각 나누기 전). ${VAR:V}·${VAR:-V} 는 지우지 않는다.
const REF_REMOVE = [/\$\{\{[\s\S]*?\}\}/g, /\{\{[\s\S]*?\}\}/g, /\$\{[A-Za-z_][\w.]*\}/g, /\$\{[A-Za-z_]\w*:-\}/g, /\$\{[A-Za-z_]\w*:\?[^}]*\}/g];
// 참조 조각 판정(조각 전체가 참조일 때만 제외).
const isRef = (v) =>
  /^\$[A-Za-z_]\w*$/.test(v) || /^\$\{[^{}:]*\}$/.test(v) || /^<[^<>]*>$/.test(v) || /^%[^%\s]+%$/.test(v) || /^\{\{[\s\S]*\}\}$/.test(v);

// 형식 규칙. redact: 응답 가림에 쓰는 기존 정규식(없으면 가림에 쓰지 않는다). detect: 외부 전송 검사 정규식.
// check: 잡힌 뒤 값을 한 번 더 본다(true 면 비밀값). 새 형식은 모두 redact: null 이라 응답 가림 동작은 바뀌지 않는다.
export const FORMAT_SECRET_RULES = Object.freeze([
  { kind: "개인키 블록", redact: /-----BEGIN[^-]*-----[\s\S]*/g, detect: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { kind: "서비스 토큰·키", redact: /sk-[A-Za-z0-9_-]{16,}/g, detect: /(?<![A-Za-z0-9])sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/ },
  { kind: "서비스 토큰·키", redact: /gh[pousr]_[A-Za-z0-9_]{16,}/g, detect: /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{30,}/ },
  { kind: "서비스 토큰·키", redact: /github_pat_[A-Za-z0-9_]{16,}/g, detect: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{30,}/ },
  { kind: "서비스 토큰·키", redact: /(?:AKIA|ASIA)[0-9A-Z]{12,}/g, detect: /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/ },
  { kind: "서비스 토큰·키", redact: /xox[baprs]-[A-Za-z0-9-]{8,}/g, detect: /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}/ },
  { kind: "서비스 토큰·키", redact: null, detect: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}/ },
  { kind: "서비스 토큰·키", redact: /eyJ[A-Za-z0-9_\-.]{4,}/g, detect: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  // 값에 숫자가 있을 때만 실제 값으로 본다(Bearer ${TOKEN}·예시 문구 제외).
  { kind: "인증 헤더 값", redact: /Bearer\s+\S+/gi, detect: /Bearer\s{1,3}([A-Za-z0-9._~+\/=-]{16,})/i, check: (m) => /\d/.test(m[1]) },
  { kind: "인증 헤더 값", redact: null, detect: /authorization["']?[ \t]{0,3}[:=][ \t]{0,3}["']?(?:(?:bearer|basic|token)[ \t]{1,3})?([A-Za-z0-9+\/=._~-]{16,})/i, check: (m) => /\d/.test(m[1]) },
  {
    kind: "접속 URL 자격 증명",
    redact: null,
    detect: /[a-z][a-z0-9+.-]{1,20}:\/\/[^\s\/:@"'<>`]{0,100}:([^\s\/@"'<>`]{1,200})@[^\s"'<>`]{1,200}/i,
    check: (m) => !isRef(m[1]),
  },
  { kind: "서비스 토큰·키", redact: null, detect: /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}/ },
  { kind: "서비스 토큰·키", redact: null, detect: /(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{20,}/ },
  { kind: "서비스 토큰·키", redact: null, detect: /(?<![A-Za-z0-9])[sr]k_live_[A-Za-z0-9]{16,}/ },
  { kind: "서비스 토큰·키", redact: null, detect: /(?<![A-Za-z0-9])GOCSPX-[A-Za-z0-9_-]{20,}/ },
  { kind: "서비스 토큰·키", redact: null, detect: /(?<![A-Za-z0-9])xapp-[A-Za-z0-9-]{20,}/ },
  { kind: "서비스 토큰·키", redact: null, detect: /(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}/ },
  { kind: "서비스 토큰·키", redact: null, detect: /AccountKey=([A-Za-z0-9+\/=]{20,})/, check: (m) => /\d/.test(m[1]) },
  { kind: "인증 토큰 값", redact: null, detect: /_authToken\s*=\s*([^\s"'`$]{16,})/, check: (m) => /\d/.test(m[1]) },
  { kind: "웹훅 주소", redact: null, detect: /hooks\.slack\.com\/services\/T[A-Za-z0-9]{6,}\/B[A-Za-z0-9]{6,}\/[A-Za-z0-9]{8,}/ },
  { kind: "개인키 블록", redact: null, detect: /LS0tLS1CRUdJTi[A-Za-z0-9+\/=]{8,}/ },
  { kind: "인증 설정 값", redact: null, detect: /\.dockerconfigjson["']?\s*[:=]\s*["']?([A-Za-z0-9+\/=]{20,})/, check: (m) => /\d/.test(m[1]) },
  { kind: "인증 설정 값", redact: null, detect: /"auth"\s*:\s*"([A-Za-z0-9+\/=]{12,})"/, check: (m) => /\d/.test(m[1]) },
]);

// 응답 가림용 형식 정규식(기존 순서 유지). auto-review-request.mjs 가 키워드 가림 앞에 쓴다.
export const FORMAT_REDACT_PATTERNS = Object.freeze(FORMAT_SECRET_RULES.filter((r) => r.redact).map((r) => r.redact));

const DETECT_RULES = FORMAT_SECRET_RULES.map((r) => ({
  kind: r.kind,
  check: r.check,
  re: new RegExp(r.detect.source, r.detect.flags.includes("g") ? r.detect.flags : `${r.detect.flags}g`),
}));

// ---- 이름 찾기와 제외 ----
const NAME_KEYWORD = /password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential|비밀번호/gi;
const KEY_LEFT = /[A-Za-z0-9_.\-]*$/;
const KEY_RIGHT = /^[A-Za-z0-9_.\-]*/;
const EXCLUDED_KEY = /(?:name|_arn|_url|_file|_path|ref)$/i;
const VAULT_SECRET_ID = /secret_id$/i;
const DIGEST_KEY = /(?:sha\d*|digest|checksum)$/i;
const isExcludedKey = (key) =>
  EXCLUDED_KEY.test(key) || (/_id$/i.test(key) && !VAULT_SECRET_ID.test(key)) || DIGEST_KEY.test(key);

// 조각 나누기 구분자. "=" 는 조각 안에서 다시 나눈다(뒤의 == 는 base64 끝의 패딩이라 조각 판정에 영향이 없다).
const DELIM = /[\s"'`,;(){}|<>:]+/;
const EXAMPLE_WORD = /^(?:example|sample|dummy|placeholder|changeme|your|test|fake|redacted|x{4,})$/i;

// 식별자 모양: 하이픈·점·밑줄·슬래시로 이은 단어열이 모두 "소문자만", "대문자만", "숫자만"이거나 4자 이하 짧은 영숫자(e2e 등)다.
// 파일 경로·저장소 경로·버전·dev-identity-e2e·platform-tls-2024·RPL-541 같은 이름을 제외한다.
// 한 단어 안에 대소문자·숫자가 섞이면 제외하지 않는다. 특수문자(+ = $ ! @ 등)가 있으면 제외하지 않는다(/가 든 base64 AWS 키 포함).
const NAME_WORD = /^(?:[a-z]+|[A-Z]+|\d+|(?=.*\d)(?=.*[a-z])[a-z0-9]{1,4})$/;
export function isIdentifierLike(value) {
  // UUID 모양은 식별자로 제외하지 않는다. 이름 뒤 UUID 값도 비밀값일 수 있다.
  if (!/^[A-Za-z0-9._\-/#]+$/.test(value)) return false;
  const words = value.split(/[-_./#]+/);
  if (!words.every((w) => w !== "" && NAME_WORD.test(w))) return false;
  // 글자와 숫자가 섞인 짧은 단어(e2e·v2·db1)는 한 개까지만 허용한다. 두 개 이상이면 x7kq-9mpz-2lvb 처럼 무작위 값이다.
  return words.filter((w) => /\d/.test(w) && /[a-z]/i.test(w)).length <= 1;
}

// 조각 하나가 실제 값처럼 보이는지. 따옴표 안이면 quoted=true.
export function looksRealSecret(value, quoted = false) {
  if (typeof value !== "string" || value.length < 12 || /\s/.test(value)) return false;
  if (isIdentifierLike(value)) return false;
  if (quoted && /['"`]/.test(value)) return true; // 다른 종류 따옴표가 든 값
  if (isRef(value)) return false;
  if (value.split(/[-_. \t]+/).some((w) => EXAMPLE_WORD.test(w))) return false;
  if (!quoted) {
    if (/^[A-Za-z_]\w*(?:\.\w+|\[\d+\])+$/.test(value)) return false; // 점·인덱스로 이은 참조(var.x, data.x.y)
    if (/^[A-Z0-9]+(?:_[A-Z0-9]+)+$/.test(value)) return false; // 환경 변수 이름형
    return /\d/.test(value) && /[A-Za-z]/.test(value);
  }
  if (/\d/.test(value) && /[A-Za-z]/.test(value)) return true;
  return value.length >= 16 && ((/[a-z]/.test(value) && /[A-Z]/.test(value)) || /[!@#$%^&*+=?]/.test(value));
}

// 따옴표 안 값들을 꺼낸다(같은 종류로만 닫는다). 꺼낸 자리는 공백으로 바꿔 남은 부분을 돌려준다.
function takeQuoted(s) {
  const segs = [];
  let rest = s;
  for (const re of [/"([^"\n]*)"/g, /'([^'\n]*)'/g, /`([^`\n]*)`/g]) {
    rest = rest.replace(re, (_, body) => {
      segs.push(body);
      return " ";
    });
  }
  return { segs, rest };
}

// 한 덩어리(따옴표 안 또는 따옴표 밖)를 판정한다. 통째로와 조각 단위 둘 다 본다.
function judgeChunk(chunk, quoted) {
  if (quoted) {
    if (looksRealSecret(chunk, true)) return true;
    return chunk.split(/[\s,;(){}|<>:=]+/).some((p) => looksRealSecret(p, true));
  }
  // 따옴표 밖 조각은 "=" 로도 나눈다(base64 끝의 == 패딩은 나눈 뒤 앞부분만 본다).
  return chunk.split(/=+/).some((p) => looksRealSecret(p, false));
}

// 이름 뒤쪽 꼬리(최대 300자)를 판정한다. mode: "config" | "code".
function judgeTail(tail0, mode) {
  // 키 자체의 닫는 따옴표(JSON·YAML 키)를 먼저 떼고, 참조를 지운 뒤 ${VAR:V} 의 "${VAR:" 머리를 떼어 V 만 남긴다.
  let tail = tail0.replace(/^\\?["'`]/, " ");
  for (const re of REF_REMOVE) tail = tail.replace(re, " ");
  // 해시 참조: @ 나 sha256: 뒤의 40·64자 16진수는 다이제스트 식별자다.
  tail = tail.replace(/(?:@|sha256:)[0-9a-f]{40,64}(?![0-9a-f])/gi, " ");
  tail = tail.replace(/\$\{[A-Za-z_]\w*:-?/g, " ");
  const { segs, rest } = takeQuoted(tail);
  if (segs.some((seg) => judgeChunk(seg, true))) return true;
  if (mode === "code" || mode === "hcl") return false;
  return rest.split(DELIM).some((piece) => piece !== "" && judgeChunk(piece, false));
}

// 줄 모드. config: 설정 엄격(따옴표 없는 조각도 본다). code: 따옴표 안 값만. prose: 문장 줄(이름 바로 뒤 구분자·따옴표·표 셀만 본다).
function lineMode(raw, fileKind, strict) {
  if (fileKind === "code") {
    const body = raw.replace(/^[+\- ]+/, "").trimStart();
    return /^(?:\/\/|#|\/\*|\*|--|;)/.test(body) ? "config" : "code";
  }
  // HCL(.tf): 실제 문자열 값은 항상 따옴표 안에 있으므로 따옴표 안만 본다. 따옴표 없는 식(참조·비교·삼항·함수 호출)은 참조로 둔다. heredoc 안은 설정 파일처럼 엄격하게 본다.
  if (fileKind === "hcl") return strict ? "config" : "hcl";
  if (fileKind === "prose") {
    if (strict) return "config";
    // "키: 값" 또는 "키=값" 줄(목록 기호 포함)은 설정 파일처럼 엄격하게 본다.
    // 공백 반복이 겹치지 않도록 각 부분의 길이를 고정한다(긴 공백 줄에서 되돌아가기 방지).
    if (/^[+\- ]?\s{0,8}[-*]?\s{0,8}[A-Za-z_][\w.\-]{0,80}\s{0,8}[:=]\s{0,8}\S/.test(raw)) return "config";
    return "prose";
  }
  return "config";
}

// 코드 울타리(```, ~~~)가 짝이 맞는 문서만 문장 모드로 본다. 짝이 안 맞거나 울타리 안의 줄은 엄격하게 본다.
const FENCE = /^[+\- ]*(?:```|~~~)/;
// .tf 의 heredoc(<<EOF ... EOF) 안 줄은 엄격하게 본다.
const HEREDOC_OPEN = /<<-?\s*["']?([A-Za-z_]\w*)/;
function heredocStrict(lines) {
  let marker = null;
  return lines.map((l) => {
    const body = l.replace(/^[+\- ]/, "");
    if (marker !== null) {
      if (body.trim() === marker) marker = null;
      return true;
    }
    const m = HEREDOC_OPEN.exec(body);
    if (m) marker = m[1];
    return false;
  });
}

function strictFlags(lines, fileKind) {
  if (fileKind === "hcl") return heredocStrict(lines);
  return fenceStrict(lines, fileKind);
}

function fenceStrict(lines, fileKind) {
  if (fileKind !== "prose") return lines.map(() => false);
  const count = lines.filter((l) => FENCE.test(l)).length;
  if (count % 2 === 1) return lines.map(() => true);
  let inside = false;
  return lines.map((l) => {
    if (FENCE.test(l)) {
      inside = !inside;
      return true;
    }
    return inside;
  });
}

// 문장 줄 판정: 이름 바로 뒤의 구분자(: = => is 은/는, key 허용)에 이어진 첫 값, 따옴표·백틱으로 감싼 값, 표 셀 값만 본다.
const PROSE_SEP = /^\s{0,40}\*{0,2}\s{0,40}(?:(?:key|keys)\s{1,8})?(?::\*{0,2}|=>|=(?!=)|(?:is|은|는)(?=\s))\s{0,8}\*{0,2}\s{0,8}/i;
function proseHit(raw, kwEnd, rightLen) {
  const rest = raw.slice(kwEnd + rightLen);
  const { segs } = takeQuoted(rest);
  if (segs.some((seg) => judgeChunk(seg, true))) return true;
  const cell = /^\s*\|([^|]*)\|/.exec(rest);
  if (cell) {
    const v = cell[1].trim().split(/\s+/)[0] ?? "";
    if (v && judgeChunk(v.replace(/[.,;:)\]]+$/, ""), false)) return true;
  }
  const sep = PROSE_SEP.exec(rest);
  if (!sep) return false;
  const token = rest.slice(sep[0].length).trim().split(/\s+/)[0] ?? "";
  return token !== "" && judgeChunk(token.replace(/[.,;:)\]]+$/, ""), false);
}

// 이름 줄 뒤에 값이 없다고 보고 다음 줄을 볼지(이름만 있는 줄, 블록 스칼라, k8s·HCL 이름 줄)
// "=" 는 뒤에 내용이 있을 때만 키로 본다(= 로 끝난 base64 패딩 줄은 값이다).
// "=" 키 모양은 뒤가 공백·"="가 아닐 때만 본다("abc==" 는 키가 아니라 base64 값이다).
const isKeyLike = (t) => /^-?\s*[A-Za-z_][\w.-]*\s*(?::|=\s*[^\s=])/.test(t);

// 정규식 정의의 인자 문자열(re.compile, new RegExp, Regex, Pattern.compile)은 기본적으로 원문 그대로 판정한다(차단 동작 유지).
// 아래 조건을 모두 만족하는 인자만 이름+값 판정에서 뺀다. (1) 확실한 정규식 문법이 하나 이상 있다, (2) 인자 전체를 빠짐없이 토큰으로 나눌 수 있다
// (모르는 이스케이프 \x41·\u0041·\k·\1, 닫히지 않은 괄호나 대괄호, {n}·{n,m} 수량자, 이름 있는 그룹은 불가. 문자 클래스 범위는 a-z·A-Z·0-9만,
// 리터럴은 공백 : . _ - 만 허용), (3) 글자로 남는 조각은 예약어 네 개(secrets·vars·env·inherit, 소문자 정확히 일치)만 허용한다,
// (4) 조각을 토큰 없이 모두 이어 붙인 값도 비밀값 모양이 아니어야 한다. 그리고 호출 앞의 자격 증명 이름은 정규식 변수 이름이어야 하며(blankRegexArgs),
// 바로 앞 줄이 이름만 있는 줄이면 면제하지 않는다.
// 형식 규칙(원문)과 같은 줄의 다른 값 검사는 그대로다.
const REGEX_CALL_RE = /(re\.compile|new RegExp|\bRegex|Pattern\.compile)\s*\(\s*(r?)(["'`])((?:\\.|(?!\3)[^\\\n])*)\3/g;
const REGEX_CERTAIN = /\\[wWdDsSbBAzZ]|\[|\(\?/;
const RX_CLASS_ESC = /[wWdDsSbBAzZ]/;
// 문자 클래스 범위는 a-z, A-Z, 0-9 세 가지 전체 범위만 면제 대상이다.
const RX_RANGE_OK = /^(?:a-z|A-Z|0-9)$/;
// 면제 가능한 글자 조각은 GitHub Actions 예약어 닫힌 목록(소문자 정확히 일치)뿐이다.
const RX_RESERVED = new Set(["secrets", "vars", "env", "inherit"]);
// 인자 본문을 토큰으로 나눈다. 실패하면 null(면제하지 않는다). 조각은 글자·숫자가 끊기는 곳까지, 정규식 토큰은 이어 붙이는 쪽으로 투명하게 본다.
function tokenizeRegexBody(body) {
  const frags = [];
  let cur = "";
  let joined = "";
  let depth = 0;
  // 글자가 아닌 리터럴은 공백 : . _ - 만 허용한다. 그 밖이면 면제하지 않는다.
  let badLit = false;
  const lit = (ch) => {
    if (!/[A-Za-z0-9]/.test(ch) && !" :._-".includes(ch)) badLit = true;
    joined += ch;
    if (/[A-Za-z0-9]/.test(ch)) cur += ch;
    else if (cur !== "") {
      frags.push(cur);
      cur = "";
    }
  };
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === "\\") {
      const n = body[i + 1];
      if (n === undefined || /[A-Za-z0-9]/.test(n) && !RX_CLASS_ESC.test(n)) return null; // 모르는 이스케이프(\x41, \u0041, \k, \1)
      if (RX_CLASS_ESC.test(n)) i += 2;
      else {
        lit(n);
        i += 2;
      }
      continue;
    }
    if (c === "(") {
      if (body[i + 1] === "?") {
        const named = /^\(\?P?<([A-Za-z_]\w*)>/.exec(body.slice(i));
        if (named) return null; // 이름 있는 그룹은 면제하지 않는다
        const m = /^\(\?(?:<=|<!|[:=!]|i:|i\))/.exec(body.slice(i));
        if (!m) return null;
        if (!m[0].endsWith(")")) depth += 1; // (?i) 플래그는 닫는 괄호가 없다
        i += m[0].length;
        continue;
      }
      depth += 1;
      i += 1;
      continue;
    }
    if (c === ")") {
      depth -= 1;
      if (depth < 0) return null;
      i += 1;
      continue;
    }
    if (c === "[") {
      let j = i + 1;
      if (body[j] === "^") j += 1;
      if (body[j] === "]") return null; // 빈 문자 클래스는 판정하지 않는다
      let k = j;
      while (k < body.length && body[k] !== "]") k += body[k] === "\\" ? 2 : 1;
      if (k >= body.length) return null; // 닫히지 않은 문자 클래스
      const content = body.slice(j, k);
      let p = 0;
      while (p < content.length) {
        const ch = content[p];
        if (ch === "\\") {
          const n = content[p + 1];
          if (n === undefined || (/[A-Za-z0-9]/.test(n) && !RX_CLASS_ESC.test(n))) return null;
          if (RX_CLASS_ESC.test(n)) p += 2;
          else {
            lit(n);
            p += 2;
          }
          continue;
        }
        if (content[p + 1] === "-" && p + 2 < content.length) {
          // 범위는 소문자-소문자, 대문자-대문자, 숫자-숫자의 오름차순만 클래스 모양으로 본다. 그 밖(X-9, m-Q 등)은 면제하지 않는다.
          if (content[p + 2] === "\\" || !RX_RANGE_OK.test(content.slice(p, p + 3))) return null;
          p += 3;
          continue;
        }
        lit(ch);
        p += 1;
      }
      i = k + 1;
      continue;
    }
    if (c === "{") return null; // 수량자 {n}, {n,m}은 면제하지 않는다
    if (c === "}" || c === "]") return null;
    if ("*+?|^$.".includes(c)) {
      // 선택지 경계(|)는 조각을 끊는다. 선택지끼리 이어진 글자로 보지 않는다(joined 판정은 그대로 이어 붙인다).
      if (c === "|" && cur !== "") {
        frags.push(cur);
        cur = "";
      }
      i += 1;
      continue;
    }
    lit(c);
    i += 1;
  }
  if (badLit || depth !== 0) return null;
  if (cur !== "") frags.push(cur);
  return { frags, joined };
}
// 면제 여부. true 면 이름+값 판정에서 뺀다. 조건 하나라도 어긋나면 false(원문 판정).
export function regexArgExempt(body) {
  if (!REGEX_CERTAIN.test(body)) return false;
  const t = tokenizeRegexBody(body);
  if (t === null) return false;
  if (!t.frags.every((f) => RX_RESERVED.has(f))) return false;
  if (looksRealSecret(t.joined, true)) return false;
  if (t.frags.some((f) => looksRealSecret(f, true))) return false;
  return true;
}
// 정규식 변수 이름: 끝이 RE·REGEX·REGEXP·RX·PATTERN(대소문자 무관)이고 그 앞이 _ 또는 소문자·숫자(camelCase 경계)다.
function isRegexVarName(id) {
  const m = /(RE|REGEXP|REGEX|RX|PATTERN)$/i.exec(id);
  if (!m || m.index === 0) return false;
  const before = id[m.index - 1];
  return before === "_" || /[a-z0-9]/.test(before);
}
const KW_IN_TEXT = new RegExp(NAME_KEYWORD.source, "i");
const NAME_ONLY_TAIL = new RegExp("(?:" + NAME_KEYWORD.source + ")[\\s\"'`:=+\\-]*$", "i");
// prevNameOnly: 바로 앞 줄이 자격 증명 이름만 있는 줄이면(값은 다음 줄) 이 줄의 정규식 인자는 면제하지 않는다.
function blankRegexArgs(line, prevNameOnly = false) {
  if (prevNameOnly) return line;
  return line.replace(REGEX_CALL_RE, (m, _fn, _raw, q, body) => {
    if (!regexArgExempt(body)) return m;
    // 호출 앞부분에 자격 증명 이름이 있으면, 그 이름이 정규식 변수 이름일 때만 면제한다.
    const prefix = line.slice(0, line.indexOf(m));
    if (KW_IN_TEXT.test(prefix)) {
      const idm = /([A-Za-z_][A-Za-z0-9_]*)\s*(?::|=|=>)?\s*$/.exec(prefix);
      if (!idm || !isRegexVarName(idm[1])) return m;
    }
    const openAt = m.indexOf(q);
    return `${m.slice(0, openAt + 1)}${" ".repeat(body.length)}${q}`;
  });
}

function nextLineKind(p, raw) {
  const t = raw.trim();
  if (t === "") return { done: false };
  if (p.kind === "name") {
    // 닫는 } 는 열 0에 있을 때만 변수 블록의 끝이다(validation 같은 안쪽 블록의 들여쓴 } 는 끝이 아니다).
    if (/^(?:-\s*)?name\s*[:=]/i.test(t) || /^variable\s/.test(t) || /^[+-]?\}/.test(raw)) return { done: true, kind: null };
    const vm = /(?:^|[\s,{"'])(?:value|default)["']?\s*[:=]\s*(.*)$/i.exec(t);
    if (vm) return { done: true, kind: judgeTail(` ${vm[1]}`, p.mode) ? KIND_ASSIGN : null };
    return { done: false };
  }
  // block: 이름 줄 다음의 첫 값 줄(블록 스칼라 또는 YAML 다음 줄 값). 다음 키 줄이면 값이 없다.
  if (isKeyLike(t)) return { done: true, kind: null };
  return { done: true, kind: judgeTail(` ${t}`, p.mode) ? KIND_ASSIGN : null };
}

// 이름 줄 판정. 값 조각이 있으면 바로, 없고 값을 다음 줄에 둘 모양이면 pending 을 돌려준다.
function nameLine(raw, mode, m, kwEnd, right, idx) {
  const left = KEY_LEFT.exec(raw.slice(Math.max(0, idx - 80), idx))[0];
  const key = left + m[0] + right;
  if (isExcludedKey(key)) return null;
  const tail = raw.slice(kwEnd + right.length, kwEnd + right.length + 300);
  if (judgeTail(tail, mode)) return { kind: KIND_ASSIGN };
  // 값이 다음 줄에 있을 수 있는 모양: k8s·HCL 이름 줄, variable 블록, 키만 있는 줄(블록 스칼라 포함)
  const beforeKey = raw.slice(0, idx - left.length);
  const body = raw.replace(/^[\s+\-]+/, ""); // diff 접두사·들여쓰기를 뗀 줄 머리
  // 코드 파일은 이름 줄이 구분자(= : ( +)나 이어붙이기로 끝날 때만, 바로 다음 줄 하나만 본다.
  if (mode === "code") {
    return /(?:[=:(+])\s*$/.test(raw.trimEnd()) ? { pending: { kind: "block", mode } } : null;
  }
  // variable 블록은 닫는 } 까지(최대 30줄) 기다린다. 그 사이 줄이 대기를 덮어쓰지 않는다(nameKind 참고).
  if (/^variable\s/.test(body)) return { pending: { kind: "name", mode, left: 30 } };
  if (/\bname["']?\s*[:=]\s*["']?$/i.test(beforeKey)) return { pending: { kind: "name", mode } };
  if (/^\s*["'`]?\s*[:=]?\s*(?:[|>][-+]?)?\s*$/.test(tail)) return { pending: { kind: "block", mode } };
  // .tf 식: 구분자(= ( 등)로 끝난 줄은 다음 한 줄만 값으로 본다(coalesce( 다음 줄의 "V").
  if (mode === "hcl" && /(?:[=:(+])\s*$/.test(raw.trimEnd())) return { pending: { kind: "block", mode, left: 1 } };
  return null;
}

const KW_ONE = new RegExp(NAME_KEYWORD.source, "i");
function quotedStartHit(raw) {
  for (const q of raw.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`\n]*)`/g)) {
    const body = q[1] ?? q[2] ?? q[3] ?? "";
    const k = KW_ONE.exec(body);
    if (k && judgeChunk(body.slice(k.index + k[0].length), true)) return true;
  }
  return false;
}

// 본문 한 덩어리에서 이름 기반 비밀값 종류를 찾는다. 없으면 null.
// 대기는 두 칸으로 나눠 둘 다 살아 있게 한다: name(이름·variable 블록)과 block(키 뒤 다음 줄 값).
// 한 칸의 종료나 덮어쓰기가 다른 칸을 끝내지 않는다. headerFirst: 첫 줄이 @@ 머리글 텍스트면 설정 파일 모드로 본다.
function nameKind(text, fileKind, headerFirst = false) {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  const strict = strictFlags(lines, fileKind);
  const slots = { name: null, block: null };
  const step = (slot) => {
    const p = slots[slot];
    if (!p) return null;
    const r = nextLineKind(p, slotRaw);
    if (r.done) {
      slots[slot] = null;
      return r.kind ?? null;
    }
    p.left = (p.left ?? PENDING_LIMIT) - 1;
    if (p.left <= 0) slots[slot] = null;
    return null;
  };
  let slotRaw = "";
  for (let i = 0; i < lines.length; i++) {
    const raw = blankRegexArgs(lines[i].replace(INVISIBLE, ""), i > 0 && NAME_ONLY_TAIL.test(lines[i - 1]));
    slotRaw = raw;
    const hit = step("name") ?? step("block");
    if (hit) return hit;
    const mode = i === 0 && headerFirst ? lineMode(raw, "config", false) : lineMode(raw, fileKind, strict[i]);
    // 코드·HCL: 이름이 따옴표 안에서 시작하면 닫는 따옴표까지 판정한다(${db.password:V}, URL 쿼리 &password=V).
    if ((mode === "code" || mode === "hcl") && quotedStartHit(raw)) return KIND_ASSIGN;
    for (const m of raw.matchAll(NAME_KEYWORD)) {
      const idx = m.index;
      const kwEnd = idx + m[0].length;
      const right = KEY_RIGHT.exec(raw.slice(kwEnd, kwEnd + 80))[0];
      if (mode === "prose") {
        const left = KEY_LEFT.exec(raw.slice(Math.max(0, idx - 80), idx))[0];
        if (!isExcludedKey(left + m[0] + right) && proseHit(raw, kwEnd, right.length)) return KIND_ASSIGN;
        continue;
      }
      const res = nameLine(raw, mode, m, kwEnd, right, idx);
      if (res?.kind) return res.kind;
      if (res?.pending) {
        // 새 name·variable 은 name 칸만, 새 block 은 block 칸만 바꾼다. 서로 덮어쓰거나 막지 않는다.
        const slot = res.pending.kind === "name" ? "name" : "block";
        slots[slot] = { ...res.pending, left: res.pending.left ?? (res.pending.mode === "code" ? 1 : PENDING_LIMIT) };
      }
    }
  }
  return null;
}

// 형식 규칙 검사.
function formatKind(text) {
  for (const rule of DETECT_RULES) {
    for (const m of text.matchAll(rule.re)) {
      if (!rule.check || rule.check(m)) return rule.kind;
    }
  }
  return null;
}

// 본문에서 비밀값 종류를 찾는다. fileKind: "code" 또는 "config"(모르면 설정 파일로 본다). 원문과 보이지 않는 문자를 지운 본을 모두 본다.
// 키워드가 이 개수를 넘는 입력은 시간 안에 판정할 수 없으므로 판정 불가로 보고 막는다(checkOutbound 가 판정 불가로 바꾼다).
const MAX_KEYWORD_HITS = 5000;
export function findSecretKind(text, fileKind = "config") {
  const stripped = text.replace(INVISIBLE, "");
  if ((stripped.match(NAME_KEYWORD) ?? []).length > MAX_KEYWORD_HITS) throw new Error("keyword density over limit");
  const forms = stripped === text ? [text] : [text, stripped];
  for (const t of forms) {
    const kind = formatKind(t) ?? nameKind(t, fileKind);
    if (kind !== null) return kind;
  }
  return null;
}

const CODE_EXT = new Set(["kt", "kts", "java", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "cs", "swift", "scala", "dart", "rb", "php"]);
export function fileKindOf(path) {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  if (m && CODE_EXT.has(m[1].toLowerCase())) return "code";
  if (m && /^(?:md|txt)$/i.test(m[1])) return "prose";
  if (m && /^tf$/i.test(m[1])) return "hcl";
  return "config";
}

// 비공개 자료 경로. 이름만 본다. .env.example·.env.sample·.env.template 은 허용하고 내용 검사에 맡긴다.
export function privatePathKind(path) {
  const base = path.split(/[\\/]/).pop() ?? path;
  if (/^\.env\.(?:example|sample|template)$/i.test(base)) return null;
  if (/^\.env(\..+)?$/i.test(base) || /\.env$/i.test(base) || /^\.envrc$/i.test(base)) return KIND_PATH;
  if (/\.(pem|key|p12|pfx|jks|keystore|ppk)$/i.test(base)) return KIND_PATH;
  if (/\.tfvars(\.json)?$/i.test(base) || /\.tfstate(\.|$)/i.test(base)) return KIND_PATH;
  if (/(^|[\\/])profiles[\\/]local[\\/]/i.test(path)) return KIND_PATH;
  if (/^\.?credentials$/i.test(base) || /credentials?\.(json|ya?ml|ini|txt|env|cfg|conf|toml|csv)$/i.test(base)) return KIND_PATH;
  if (/^id_(rsa|dsa|ecdsa|ed25519)/i.test(base)) return KIND_PATH;
  if (/^\.(npmrc|netrc|pgpass)$/i.test(base)) return KIND_PATH;
  if (/^kubeconfig/i.test(base) || /(^|[\\/])\.kube[\\/]config$/i.test(path)) return KIND_PATH;
  if (/(^|[\\/])\.docker[\\/]config\.json$/i.test(path)) return KIND_PATH;
  if (/^service-account.*\.json$/i.test(base)) return KIND_PATH;
  if (/^settings\.local\.json$/i.test(base)) return KIND_PATH;
  return null;
}

// diff 헤더의 경로(이름 바꾸기 전 경로 포함). 헤더 줄만 본다.
// diff 를 새 쪽·옛 쪽 hunk 조각으로 나눈다. 헤더 줄(diff --git, index, rename, 파일 헤더 ---/+++)은 버린다.
// 접두사 한 글자는 뗀다. 접두사 없는 줄(시험 입력 등)은 양쪽에 그대로 둔다.
const DIFF_META = /^(?:index |similarity |rename |copy |new file mode|deleted file mode|old mode|new mode)/;
const FILE_HEADER = /^(?:--- (?:a\/|b\/|\/dev\/null)|\+\+\+ (?:a\/|b\/|\/dev\/null))/;
function diffSides(patch) {
  const out = { neu: [], old: [] };
  let cur = { neu: [], old: [], head: false };
  let inHunk = false;
  const flush = () => {
    if (cur.neu.length) out.neu.push({ text: cur.neu.join("\n"), headerFirst: cur.head });
    if (cur.old.length) out.old.push({ text: cur.old.join("\n"), headerFirst: cur.head });
    cur = { neu: [], old: [], head: false };
  };
  for (const raw of patch.split("\n")) {
    const l = raw.replace(/\r$/, "");
    // 어느 줄도 검사 없이 버리지 않는다. @@ 뒤 머리글 텍스트는 새 hunk 의 첫 줄로 넣는다.
    if (l.startsWith("@@")) {
      flush();
      inHunk = true;
      const tail = l.replace(/^@@[^@]*@@ ?/, "");
      // 머리글 텍스트는 앞뒤 문맥이 없어 heredoc 등을 알 수 없으므로 설정 파일 모드로 본다.
      if (tail !== "") {
        cur.neu.push(tail);
        cur.old.push(tail);
        cur.head = true;
      }
      continue;
    }
    if (l.startsWith("diff --git ")) {
      flush();
      inHunk = false;
      cur.neu.push(l);
      cur.old.push(l);
      continue;
    }
    // hunk 밖의 헤더 줄(index, rename, 파일 헤더 등)도 양쪽에 그대로 넣어 검사 대상으로 둔다.
    if (!inHunk && (DIFF_META.test(l) || FILE_HEADER.test(l))) {
      cur.neu.push(l);
      cur.old.push(l);
      continue;
    }
    if (l.startsWith("\\")) {
      cur.neu.push(l);
      cur.old.push(l);
      continue;
    }
    const c = l[0];
    if (c === "+") cur.neu.push(l.slice(1));
    else if (c === "-") cur.old.push(l.slice(1));
    else if (c === " ") {
      cur.neu.push(l.slice(1));
      cur.old.push(l.slice(1));
    } else {
      cur.neu.push(l);
      cur.old.push(l);
    }
  }
  flush();
  return out;
}

// 원문 형식 규칙 + 새 쪽·옛 쪽 이름 판정. 키워드 과밀 가드는 원문 기준으로 한다.
function findPatchKind(patch, fileKind) {
  const stripped = patch.replace(INVISIBLE, "");
  if ((stripped.match(NAME_KEYWORD) ?? []).length > MAX_KEYWORD_HITS) throw new Error("keyword density over limit");
  const fmt = formatKind(patch) ?? (stripped === patch ? null : formatKind(stripped));
  if (fmt !== null) return fmt;
  const sides = diffSides(stripped);
  for (const chunk of [...sides.neu, ...sides.old]) {
    const k = nameKind(chunk.text, fileKind, chunk.headerFirst);
    if (k !== null) return k;
  }
  return null;
}

function headerPaths(patch) {
  const out = [];
  for (const line of patch.split("\n")) {
    const g = /^(?:diff --git a\/(.+?) b\/(.+)|(?:rename|copy) (?:from|to) (.+)|(?:---|\+\+\+) (?:a\/|b\/)(.+))$/.exec(line.replace(/\r$/, ""));
    if (g) out.push(...g.slice(1).filter((x) => typeof x === "string" && x !== ""));
  }
  return out;
}

// 사유에 넣을 경로: 제어·보이지 않는 문자를 공백으로 바꾸고, 비밀값 형태가 있으면 통째로 가리며, 길이를 자른다.
function safeLabel(value) {
  const clipped = [...String(value).slice(0, 1000)].slice(0, 400).join("");
  const s = clipped.replace(INVISIBLE, "").replace(CONTROL, " ").trim();
  if (findSecretKind(s, "config") !== null) return "[비밀값 형태 포함 경로]";
  const cps = [...s];
  return cps.length > LABEL_MAX ? `${cps.slice(0, LABEL_MAX).join("")}…` : s;
}

const unknown = () => ({ ok: false, kind: "판정 불가", path: UNKNOWN_PATH });
const block = (kind, path) => ({ ok: false, kind, path: safeLabel(path) });

// 외부 전송 검사 본체. input: { files: [{path, patch}], texts: [{label, text}] }
// 반환: { ok:true } 또는 { ok:false, kind, path }. 예외·형식 오류는 모두 판정 불가다.
export function checkOutbound(input) {
  try {
    const files = input?.files;
    const texts = input?.texts;
    if (!Array.isArray(files) || !Array.isArray(texts)) return unknown();
    for (const f of files) {
      if (!f || typeof f !== "object" || typeof f.path !== "string" || typeof f.patch !== "string") return unknown();
      for (const p of [f.path, ...headerPaths(f.patch)]) {
        const pathKind = privatePathKind(p);
        if (pathKind !== null) return block(pathKind, p);
        const pathSecret = findSecretKind(p, "config");
        if (pathSecret !== null) return block(pathSecret, p);
      }
      // 형식 규칙은 원문 전체에 적용한다. 이름 판정은 새 쪽(+ 제외)과 옛 쪽(- 제외)을 따로, hunk 단위로 한다.
      // 그래서 옛 임시값이 새 실제 값의 대기를 끝내지 못하고, 문맥 줄 ' }' 가 블록 끝으로 잘못 쓰이지 않는다.
      const kind = findPatchKind(f.patch, fileKindOf(f.path));
      if (kind !== null) return block(kind, f.path);
    }
    for (const t of texts) {
      if (!t || typeof t !== "object" || typeof t.label !== "string" || typeof t.text !== "string") return unknown();
      const kind = findSecretKind(t.text, "prose");
      if (kind !== null) return block(kind, t.label);
    }
    return { ok: true };
  } catch {
    return unknown();
  }
}

// 사유 문구. 종류와 정리된 경로만 쓴다. 값·길이·줄 내용은 넣지 않는다.
export function outboundReason(result) {
  if (!result || typeof result !== "object") return "외부 전송 차단: 판정 불가";
  return `외부 전송 차단: ${result.kind} 의심(${result.path})`;
}
