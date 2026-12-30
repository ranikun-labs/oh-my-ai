// RPL-541 외부 전송 검사: AI 검수 요청으로 외부에 나가는 모든 내용(patch·PR 제목·본문, 앞으로 추가될 관련 코드·계약)을 보내기 전에 검사한다. 검사에 걸리거나 판정 불가면 유료 호출 전에 막는다(호출 0회).
// 원칙:
// - 순수 함수다. 네트워크·환경 변수·파일을 읽지 않는다. 결과·사유·로그에 비밀값의 원문·일부·길이·줄 내용을 싣지 않는다.
// - 판정 불가(입력 형식 오류·예외)는 ok:false(kind "판정 불가")다. 절대 ok:true 로 넘기지 않는다.
// - 패턴 검사는 형식이 분명한 비밀값과 명백한 대입만 잡는다. 패턴 검사만으로 모든 민감정보가 안전하다고 간주하지 않는다(알려진 한계).
// - 형식 규칙은 이 파일 한 곳에 둔다. 응답 가림(auto-review-request.mjs)도 같은 redact 정규식을 쓴다. 이 모듈은 다른 모듈을 import 하지 않는다(순환 방지).
// 오탐 기준: 타입 선언·함수 호출·환경 변수 참조·${{ secrets.X }}·${VAR}·빈 값·<placeholder>·예시 값은 막지 않는다.
// 값이 '실제처럼 보인다'는 기준은 길이 12자 이상, 숫자와 영문자를 모두 포함, 공백·변수 기호 없음, 예시 단어 없음이다.

const CONTROL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;
const INVISIBLE = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const LABEL_MAX = 120;
const UNKNOWN_PATH = "입력";
const PLACEHOLDER_PASSWORD = /^(?:pass(?:word)?|pwd|x+|changeme|example|secret|\*+)$/i;

// 형식 규칙. redact: 응답 가림에 쓰는 기존 정규식(없으면 가림에 쓰지 않아 기존 가림 동작을 바꾸지 않는다).
// detect: 외부 전송 검사용 정규식(좁게 잡아 오탐을 줄인다). check: 잡힌 뒤 값을 한 번 더 본다(true 면 비밀값).
export const FORMAT_SECRET_RULES = Object.freeze([
  { kind: "개인키 블록", redact: /-----BEGIN[^-]*-----[\s\S]*/g, detect: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { kind: "서비스 토큰·키", redact: /sk-[A-Za-z0-9_-]{16,}/g, detect: /(?<![A-Za-z0-9])sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/ },
  { kind: "서비스 토큰·키", redact: /gh[pousr]_[A-Za-z0-9_]{16,}/g, detect: /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{30,}/ },
  { kind: "서비스 토큰·키", redact: /github_pat_[A-Za-z0-9_]{16,}/g, detect: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{30,}/ },
  { kind: "서비스 토큰·키", redact: /(?:AKIA|ASIA)[0-9A-Z]{12,}/g, detect: /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/ },
  { kind: "서비스 토큰·키", redact: /xox[baprs]-[A-Za-z0-9-]{8,}/g, detect: /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}/ },
  { kind: "서비스 토큰·키", redact: null, detect: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}/ },
  { kind: "서비스 토큰·키", redact: /eyJ[A-Za-z0-9_\-.]{4,}/g, detect: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  // 값에 숫자가 있을 때만 실제 값으로 본다(Bearer ${TOKEN}·예시 문구 제외). 숫자 확인은 잡힌 값에서만 해, 긴 줄에서 되돌아가기가 생기지 않게 한다.
  { kind: "인증 헤더 값", redact: /Bearer\s+\S+/gi, detect: /Bearer\s{1,3}([A-Za-z0-9._~+\/=-]{16,})/i, check: (m) => /\d/.test(m[1]) },
  { kind: "인증 헤더 값", redact: null, detect: /authorization["']?[ \t]{0,3}[:=][ \t]{0,3}["']?(?:(?:bearer|basic|token)[ \t]{1,3})?([A-Za-z0-9+\/=._~-]{16,})/i, check: (m) => /\d/.test(m[1]) },
  {
    kind: "접속 URL 자격 증명",
    redact: null,
    detect: /[a-z][a-z0-9+.-]{1,20}:\/\/[^\s\/:@"'<>`]{1,100}:([^\s\/@"'<>`]{1,200})@[^\s"'<>`]{1,200}/i,
    check: (m) => !/[$<{*]/.test(m[1]) && !PLACEHOLDER_PASSWORD.test(m[1]),
  },
]);

// 가림용 형식 정규식(기존 순서 유지). 응답 가림 모듈이 키워드 가림 앞에 이 목록을 쓴다.
export const FORMAT_REDACT_PATTERNS = Object.freeze(FORMAT_SECRET_RULES.filter((r) => r.redact).map((r) => r.redact));

// 검사용 전역 정규식(matchAll 용). 규칙 정의는 위 한 곳이고, 여기서는 플래그만 맞춘다.
const DETECT_RULES = FORMAT_SECRET_RULES.map((r) => ({
  kind: r.kind,
  check: r.check,
  re: new RegExp(r.detect.source, r.detect.flags.includes("g") ? r.detect.flags : `${r.detect.flags}g`),
}));

// (나) 대입 검사. 키 이름은 선형으로 찾고, 키 뒤의 짧은 구간만 본다(되돌아가기 없음).
const ASSIGN_KEYWORD = /password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential/gi;
const ASSIGN_SUFFIX = /^[A-Za-z0-9_.-]{0,30}\\?["']?[ \t]{0,3}[:=][ \t]{0,3}/;
const QUOTED_VALUE = /^\\?(["'`])([^"'`\\\n]{0,200})/;
// 따옴표 없는 값은 줄 머리부터 키까지가 식별자뿐인 설정 줄(.env·yaml·properties)에서만 본다. 코드 줄의 식별자는 막지 않는다.
const CONFIG_LINE_PREFIX = /^[+\- ]?[ \t]*(?:export[ \t]+)?[A-Za-z0-9_.\-]*$/;
const UNQUOTED_VALUE = /^[^\s"'`,;()]+[ \t]*$/;
const EXAMPLE_WORD = /example|placeholder|dummy|sample|changeme|redact|fake|your|test|xxxx|\*\*\*/i;

// 실제 값처럼 보이는지. 길이·문자 종류 기준이다. 예시·참조·식별자 이름은 false.
export function looksRealSecret(value) {
  if (typeof value !== "string" || value.length < 12) return false;
  if (/\s/.test(value)) return false;
  if (/[${}<>%*]/.test(value)) return false;
  if (!/\d/.test(value) || !/[A-Za-z]/.test(value)) return false;
  if (/^[A-Z0-9_]+$/.test(value)) return false; // 환경 변수 이름형
  if (/^[A-Za-z_$][\w$]*(?:\.[\w$]+)+$/.test(value)) return false; // 점으로 이은 식별자(process.env.X)
  if (EXAMPLE_WORD.test(value)) return false;
  return true;
}

function scanAssignments(text) {
  for (const line of text.split("\n")) {
    for (const m of line.matchAll(ASSIGN_KEYWORD)) {
      const start = m.index + m[0].length;
      const rest = line.slice(start, start + 260);
      const suffix = ASSIGN_SUFFIX.exec(rest);
      if (!suffix) continue;
      const after = rest.slice(suffix[0].length);
      let value = null;
      const q = QUOTED_VALUE.exec(after);
      if (q) value = q[2];
      else if (CONFIG_LINE_PREFIX.test(line.slice(0, m.index)) && UNQUOTED_VALUE.test(after)) value = after.trim();
      if (value !== null && looksRealSecret(value)) return "비밀번호·토큰 값 할당";
    }
  }
  return null;
}

// 비공개 자료 경로(다). 경로 이름만 본다. .env.example 은 허용하고 내용 검사에 맡긴다.
export function privatePathKind(path) {
  const base = path.split(/[\\/]/).pop() ?? path;
  if (/^\.env(\..+)?$/i.test(base)) return base.toLowerCase() === ".env.example" ? null : "비공개 자료 파일";
  if (/\.(pem|key|p12|pfx|jks)$/i.test(base)) return "비공개 자료 파일";
  if (/\.tfvars(\.json)?$/i.test(base) || /\.tfstate(\.|$)/i.test(base)) return "비공개 자료 파일";
  if (/(^|[\\/])profiles[\\/]local[\\/]/i.test(path)) return "비공개 자료 파일";
  if (/^\.?credentials$/i.test(base) || /credentials?\.(json|ya?ml|ini|txt|env|cfg|conf|toml|csv)$/i.test(base)) return "비공개 자료 파일";
  if (/^id_(rsa|dsa|ecdsa|ed25519)/i.test(base)) return "비공개 자료 파일";
  return null;
}

// 본문(patch·목적)에서 비밀값 종류를 찾는다. 없으면 null.
export function findSecretKind(text) {
  for (const rule of DETECT_RULES) {
    for (const m of text.matchAll(rule.re)) {
      if (!rule.check || rule.check(m)) return rule.kind;
    }
  }
  return scanAssignments(text);
}

// 사유에 넣을 경로: 제어·보이지 않는 문자를 공백으로 바꾸고, 비밀값 형태가 있으면 통째로 가리며, 길이를 자른다.
function safeLabel(value) {
  const clipped = [...String(value).slice(0, 1000)].slice(0, 400).join("");
  const s = clipped.replace(INVISIBLE, "").replace(CONTROL, " ").trim();
  if (findSecretKind(s) !== null) return "[비밀값 형태 포함 경로]";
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
      const pathKind = privatePathKind(f.path);
      if (pathKind !== null) return block(pathKind, f.path);
      const kind = findSecretKind(f.patch);
      if (kind !== null) return block(kind, f.path);
    }
    for (const t of texts) {
      if (!t || typeof t !== "object" || typeof t.label !== "string" || typeof t.text !== "string") return unknown();
      const kind = findSecretKind(t.text);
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
