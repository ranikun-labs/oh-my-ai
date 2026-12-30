// RPL-541 외부 전송 검사: AI 검수 요청으로 외부에 나가는 모든 내용(patch·PR 제목·본문, 앞으로 추가될 관련 코드·계약)을 보내기 전에 검사한다. 검사에 걸리거나 판정 불가면 유료 호출 전에 막는다(호출 0회).
// 구조: (1) 줄 정규화 → (2) 키·값 추출(넓게) → (3) 값 판정(좁게, 값 전체 기준). 형식 규칙(가)은 키와 무관하게 항상 적용한다.
// 원칙:
// - 순수 함수다. 네트워크·환경 변수·파일을 읽지 않는다. 결과·사유·로그에 비밀값의 원문·일부·길이·줄 내용을 싣지 않는다.
// - 판정 불가(입력 형식 오류·예외)는 ok:false(kind "판정 불가")다. 절대 ok:true 로 넘기지 않는다.
// - 패턴 검사만으로 모든 민감정보가 안전하다고 간주하지 않는다(알려진 한계는 PR 본문에 적는다).
// - 형식 규칙은 이 파일 한 곳에 둔다. 응답 가림(auto-review-request.mjs)도 같은 redact 정규식을 쓴다.
// - 이 모듈은 다른 모듈을 import 하지 않는다(순환 방지).

const CONTROL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;
const INVISIBLE = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const LABEL_MAX = 120;
const UNKNOWN_PATH = "입력";
const KIND_ASSIGN = "비밀번호·토큰 값 할당";
const KIND_PATH = "비공개 자료 파일";

// 참조(값 전체가 참조이면 실제 값이 아니다). 기본값이 붙은 ${VAR:-x} 는 참조로 보지 않는다.
const isRef = (v) =>
  /^\$[A-Za-z_]\w*$/.test(v) ||
  /^\$\{[^{}:]*\}$/.test(v) ||
  /^\$\{\{[\s\S]*\}\}$/.test(v) ||
  /^<[^<>]*>$/.test(v) ||
  /^%[^%\s]+%$/.test(v) ||
  /^\{\{[\s\S]*\}\}$/.test(v);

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
  // 값에 숫자가 있을 때만 실제 값으로 본다(Bearer ${TOKEN}·예시 문구 제외). 숫자 확인은 잡힌 값에서만 해 긴 줄에서 되돌아가기가 생기지 않게 한다.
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
  { kind: "서비스 토큰·키", redact: null, detect: /AccountKey=([A-Za-z0-9+\/=]{20,})/, check: (m) => /\d/.test(m[1]) },
  { kind: "인증 토큰 값", redact: null, detect: /_authToken\s*=\s*([^\s"'`$]{16,})/, check: (m) => /\d/.test(m[1]) },
  { kind: "웹훅 주소", redact: null, detect: /hooks\.slack\.com\/services\/T[A-Za-z0-9]{6,}\/B[A-Za-z0-9]{6,}\/[A-Za-z0-9]{8,}/ },
  { kind: "개인키 블록", redact: null, detect: /LS0tLS1CRUdJTi[A-Za-z0-9+\/=]{8,}/ },
  { kind: "인증 설정 값", redact: null, detect: /"\.dockerconfigjson"\s*:\s*"([A-Za-z0-9+\/=]{20,})"/, check: (m) => /\d/.test(m[1]) },
  { kind: "인증 설정 값", redact: null, detect: /"auth"\s*:\s*"([A-Za-z0-9+\/=]{12,})"/, check: (m) => /\d/.test(m[1]) },
]);

// 응답 가림용 형식 정규식(기존 순서 유지). auto-review-request.mjs 가 키워드 가림 앞에 쓴다.
export const FORMAT_REDACT_PATTERNS = Object.freeze(FORMAT_SECRET_RULES.filter((r) => r.redact).map((r) => r.redact));

// 검사용 전역 정규식(matchAll 용). 규칙 정의는 위 한 곳이고 여기서는 플래그만 맞춘다.
const DETECT_RULES = FORMAT_SECRET_RULES.map((r) => ({
  kind: r.kind,
  check: r.check,
  re: new RegExp(r.detect.source, r.detect.flags.includes("g") ? r.detect.flags : `${r.detect.flags}g`),
}));

// ---- (1) 줄 정규화: 보이지 않는 문자·CR·diff 접두사(+,-,공백) 한 글자를 뗀다. ----
const normalizeLine = (line) => line.replace(INVISIBLE, "").replace(/\r$/, "").replace(/^[+\- ]/, "");

// ---- (2) 키·값 추출 ----
const ASSIGN_KEYWORD = /password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential/gi;
const KEY_LEFT = /[A-Za-z0-9_.\-]*$/;
const KEY_RIGHT = /^[A-Za-z0-9_.\-]*/;
// 키 뒤 구분자. 그룹 1 은 닫는 따옴표·이스케이프, 그룹 2 는 연산자다. 순서가 중요하다(긴 것 먼저).
const SEP = /^\\?(["'`]?)[ \t]{0,40}(=>|:=|:[ \t]*[A-Za-z_][\w.<>\[\]|]{0,40}[ \t]*=|=|\|\||\?\?|:-|:|>)/;
// 따옴표 없는 값은 앞부분이 설정 줄 모양일 때만 본다(코드의 식별자를 막지 않으려는 기준).
const CONFIG_PREFIX = /^\s*(?:(?:export|ENV|ARG|set)\s+)?(?:[#;\/]+)?[^\s()]*$/i;
const DIRECTIVE_PREFIX = /^\s*(?:ENV|ARG|export)\s+$/i;
const EXAMPLE_WORD = /^(?:example|sample|dummy|placeholder|changeme|your|test|fake|redacted|x{4,})$/i;
const EXCLUDED_KEY = /(?:name|_arn|_url|_id|_file|_path|ref)$/i;
const DIGEST_KEY = /(?:sha\d*|digest|checksum)$/i;
const PENDING_LIMIT = 5;

// 값 파싱: 따옴표(같은 종류로만 닫는다)면 그 안 전체, 아니면 공백·따옴표·구분 기호 전까지다.
function parseValue(rest) {
  const q = /^\\?(["'`])/.exec(rest);
  if (q) {
    const body = rest.slice(q[0].length);
    const end = body.indexOf(q[1]);
    if (end < 0) return null;
    let value = body.slice(0, end);
    if (value.endsWith("\\")) value = value.slice(0, -1);
    return { value, quoted: true };
  }
  const u = /^[^\s"'`,;()<>{}\[\]]*/.exec(rest)[0];
  return u === "" ? null : { value: u, quoted: false };
}

// ---- (3) 값 판정: 값 전체 기준으로 좁게. 12자 미만은 판정하지 않는다(한계). ----
export function looksRealSecret(value, quoted = false) {
  if (typeof value !== "string" || value.length < 12 || /\s/.test(value)) return false;
  if (quoted && /['"`]/.test(value)) return true; // 다른 종류 따옴표가 든 값은 비밀로 본다
  if (value.includes("://")) return false; // URL 값은 URL 규칙에서 본다
  if (isRef(value)) return false;
  if (value.split(/[-_. \t]+/).some((w) => EXAMPLE_WORD.test(w))) return false;
  if (!quoted) {
    if (value.includes(":")) return false; // ARN·호스트:포트 형태
    if (/^[A-Z0-9]+(?:_[A-Z0-9]+)+$/.test(value)) return false; // 환경 변수 이름형
    if (/^[A-Za-z_]\w*(?:\.\w+|\[\d+\])+$/.test(value)) return false; // 점·인덱스로 이은 참조(var.x, data.x[0].y)
    return /\d/.test(value) && /[A-Za-z]/.test(value);
  }
  if (/\d/.test(value) && /[A-Za-z]/.test(value)) return true;
  return value.length >= 16 && ((/[a-z]/.test(value) && /[A-Z]/.test(value)) || /[!@#$%^&*+=?]/.test(value));
}

// 키 이름 제외: Name·_arn·_url·_id·_file·_path·Ref 로 끝나는 키, sha·digest·checksum 으로 끝나는 키는 대입 검사에서 뺀다.
const isExcludedKey = (key) => EXCLUDED_KEY.test(key) || DIGEST_KEY.test(key);

function evaluate(key, prefix, v) {
  if (isExcludedKey(key)) return false;
  if (!v.quoted && !CONFIG_PREFIX.test(prefix)) return false;
  return looksRealSecret(v.value, v.quoted);
}

// 키워드 한 번의 결과: { kind } | { pending } | null
function keywordHit(line, m) {
  const idx = m.index;
  const kwEnd = idx + m[0].length;
  const left = KEY_LEFT.exec(line.slice(Math.max(0, idx - 80), idx))[0];
  const right = KEY_RIGHT.exec(line.slice(kwEnd, kwEnd + 80))[0];
  const key = left + m[0] + right;
  const prefix = line.slice(0, idx - left.length);
  const after = line.slice(kwEnd + right.length, kwEnd + right.length + 300);
  const sep = SEP.exec(after);
  if (sep) {
    const rest = after.slice(sep[0].length).replace(/^[ \t]+/, "");
    if (rest === "") {
      // 값이 다음 줄에 있는 YAML 키(password:)는 다음 줄을 본다.
      return sep[2] === ":" && !isExcludedKey(key) ? { pending: { kind: "yaml", key } } : null;
    }
    const v = parseValue(rest);
    return v && evaluate(key, prefix, v) ? { kind: KIND_ASSIGN } : null;
  }
  // ENV·ARG·export 뒤 공백 구분(ENV DB_PASSWORD V)
  if (DIRECTIVE_PREFIX.test(prefix) && /^[ \t]+\S/.test(after)) {
    const v = parseValue(after.trimStart());
    return v && evaluate(key, prefix, v) ? { kind: KIND_ASSIGN } : null;
  }
  if (!isExcludedKey(key)) {
    if (after === "" && /name\s*:\s*$/i.test(prefix)) return { pending: { kind: "k8s", key } }; // k8s env 이름 → 다음 value:
    if (/^\s*variable\s/.test(line)) return { pending: { kind: "hcl", key } }; // Terraform variable → 다음 default =
  }
  return null;
}

// 다음 줄(최대 PENDING_LIMIT 줄)에서 값을 찾는다. 다음 name·variable·닫는 줄을 만나면 멈춘다.
function resolvePending(p, line) {
  const judge = (v) => (v && evaluate(p.key, "", v) ? KIND_ASSIGN : null);
  if (p.kind === "k8s") {
    const m = /^\s*value\s*:\s*(.*)$/.exec(line);
    if (m) return { done: true, kind: judge(parseValue(m[1].trim())) };
    return /^\s*(?:-\s*)?name\s*:/.test(line) || /^\s*variable\s/.test(line) ? { done: true, kind: null } : { done: false };
  }
  if (p.kind === "hcl") {
    const m = /^\s*default\s*=\s*(.*)$/.exec(line);
    if (m) return { done: true, kind: judge(parseValue(m[1].trim())) };
    return /^\s*\}/.test(line) ? { done: true, kind: null } : { done: false };
  }
  // yaml: 빈 줄은 건너뛴다. 다음 키(key:)가 나오면 값이 없다.
  const t = line.trim();
  if (t === "") return { done: false };
  if (/^[A-Za-z_][\w.-]*\s*:/.test(t)) return { done: true, kind: null };
  return { done: true, kind: judge(parseValue(t)) };
}

// 본문 한 덩어리에서 대입형 비밀값 종류를 찾는다. 없으면 null.
function assignmentKind(text) {
  const lines = text.split("\n").map(normalizeLine);
  let pending = null;
  for (const line of lines) {
    if (pending) {
      const r = resolvePending(pending, line);
      if (r.done) {
        if (r.kind) return r.kind;
        pending = null;
      } else {
        pending.left -= 1;
        if (pending.left <= 0) pending = null;
      }
    }
    for (const m of line.matchAll(ASSIGN_KEYWORD)) {
      const r = keywordHit(line, m);
      if (r?.kind) return r.kind;
      if (r?.pending) pending = { ...r.pending, left: PENDING_LIMIT };
    }
  }
  return null;
}

// 형식 규칙 검사. 기존 형식 규칙과 새 형식 규칙을 같은 방식으로 본다.
function formatKind(text) {
  for (const rule of DETECT_RULES) {
    for (const m of text.matchAll(rule.re)) {
      if (!rule.check || rule.check(m)) return rule.kind;
    }
  }
  return null;
}

// 본문에서 비밀값 종류를 찾는다. 원문과 보이지 않는 문자를 지운 본을 모두 본다(m3).
export function findSecretKind(text) {
  const stripped = text.replace(INVISIBLE, "");
  const forms = stripped === text ? [text] : [text, stripped];
  for (const t of forms) {
    const kind = formatKind(t) ?? assignmentKind(t);
    if (kind !== null) return kind;
  }
  return null;
}

// 비공개 자료 경로(다). 이름만 본다. .env.example·.env.sample·.env.template 은 허용하고 내용 검사에 맡긴다.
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

// diff 헤더의 경로(이름 바꾸기 전 경로 포함). 본문 줄이 아니라 헤더 줄만 본다.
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
      // 경로: 새 경로와 diff 헤더의 옛 경로(이름 바꾸기)를 모두 본다.
      for (const p of [f.path, ...headerPaths(f.patch)]) {
        const pathKind = privatePathKind(p);
        if (pathKind !== null) return block(pathKind, p);
        const pathSecret = findSecretKind(p);
        if (pathSecret !== null) return block(pathSecret, p);
      }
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
