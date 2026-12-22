// RPL-309: PreToolUse(Bash) 판정 — `gh api` 읽기(GET) 호출만 확인 창 없이 허용한다.
// 권한 규칙(접두사·glob)은 "GET만"을 표현하지 못하므로 훅으로 판정한다.
//
// 원칙: 이 모듈은 "허용"만 돌려준다. 그 밖의 모든 경우는 null을 돌려주고, 호출자는 무출력으로
// 끝난다(기본 동작 = 확인 창 유지). deny는 내리지 않는다. 파싱 실패·예외도 null(fail-closed).
//
// 허용 조건 (모두 만족해야 함):
// - 명령이 정확히 `gh api <endpoint> [옵션…]` 한 번이다 (연결자·치환·glob·브레이스 없음)
// - 메서드가 없거나 GET이다 (`-X GET`, `-XGET`, `--method GET`, `--method=GET`)
// - 필드·입력 옵션이 없다 (`-f` `-F` `--field` `--raw-field` `--input` 및 붙여쓴 형태 전부)
// - endpoint 가 정확히 하나이고 graphql 이 아니다
// - 옵션은 아래 허용 목록에 있는 것만 통과한다 (모르는 옵션 = 거부)
//
// 따옴표 규칙: 작은따옴표 안은 셸이 해석하지 않으므로 `|`·`;` 등을 허용한다(예: --jq '.a | .b').
// 큰따옴표 안은 `$`·백틱·백슬래시가 확장되므로 거부한다.

// 따옴표 밖에서 거부하는 문자: 연결자·치환·리디렉션·서브셸·줄바꿈·이스케이프·glob·브레이스·틸드·history.
const BARE_DENY = new Set([";", "&", "|", "`", "$", "(", ")", "<", ">", "\n", "\r", "\\", "*", "?", "[", "]", "{", "}", "~", "!", "#"]);

const LONG_BOOL = new Set(["--paginate", "--slurp", "--include", "--silent", "--verbose"]);
// --hostname 은 허용하지 않는다: 요청 대상 호스트를 바꿔 토큰이 외부로 나갈 수 있다 (RPL-309 F2).
const LONG_VALUE = new Set(["--method", "--jq", "--template"]);
const SHORT_BOOL = new Set(["-i"]);
const SHORT_VALUE = new Set(["-X", "-q", "-t"]);

// gojq 필터는 `env`와 `$ENV`로 환경변수(토큰 포함)를 읽을 수 있다 (RPL-309 F1).
// `$`가 있거나 `env` 단어가 있으면 판단하지 않는다. `.environment`처럼 단어 일부는 통과시킨다.
function isUnsafeJqFilter(filter) {
  return filter.includes("$") || /\benv\b/.test(filter);
}

// endpoint 는 상대 경로만 허용한다. 스킴·호스트·userinfo가 들어가면 외부 호스트로 나갈 수 있다 (RPL-309 F2).
function isRelativeEndpoint(endpoint) {
  if (endpoint.includes("@") || endpoint.includes("://") || endpoint.startsWith("//")) return false;
  const path = endpoint.split("?")[0];
  return /^\/?[A-Za-z0-9._\-/]+$/.test(path);
}

// 셸 토큰화. 해석할 수 없으면 null. 따옴표 밖 금지 문자나 닫히지 않은 따옴표도 null.
export function tokenizeShellWords(command) {
  const tokens = [];
  let cur = null;
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    // 따옴표 안 줄바꿈은 셸에서 명령 경계가 될 수 있으므로 판정 불가로 본다(주석 뒤 따옴표가 다음 줄을 삼키는 우회 차단).
    if (ch === "\n" || ch === "\r") return null;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') { quote = null; continue; }
      if (ch === "$" || ch === "`" || ch === "\\") return null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur = cur ?? ""; continue; }
    if (ch === " " || ch === "\t") {
      if (cur !== null) { tokens.push(cur); cur = null; }
      continue;
    }
    if (BARE_DENY.has(ch)) return null;
    cur = (cur ?? "") + ch;
  }
  if (quote !== null) return null;
  if (cur !== null) tokens.push(cur);
  return tokens;
}

// 허용이면 { endpoint, method: "GET" } , 아니면 null.
export function decideGhApiRead(command) {
  if (typeof command !== "string" || command.length === 0) return null;
  const tokens = tokenizeShellWords(command);
  if (!tokens || tokens.length < 3) return null;
  if (tokens[0] !== "gh" || tokens[1] !== "api") return null;

  const positional = [];
  for (let i = 2; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const name = eq === -1 ? t : t.slice(0, eq);
      if (LONG_BOOL.has(name)) {
        if (eq !== -1) return null;
        continue;
      }
      if (LONG_VALUE.has(name)) {
        const value = eq !== -1 ? t.slice(eq + 1) : tokens[++i];
        if (value === undefined) return null;
        if (name === "--method" && value !== "GET") return null;
        if (name === "--jq" && isUnsafeJqFilter(value)) return null;
        continue;
      }
      return null; // --field, --raw-field, --input, --header 등 포함, 모르는 옵션은 전부 거부
    }
    if (t.startsWith("-") && t.length > 1) {
      if (SHORT_BOOL.has(t)) continue;
      if (t === "-XGET") continue;
      if (SHORT_VALUE.has(t)) {
        const value = tokens[++i];
        if (value === undefined) return null;
        if (t === "-X" && value !== "GET") return null;
        if (t === "-q" && isUnsafeJqFilter(value)) return null;
        continue;
      }
      return null; // -f, -F, -fbody=x, -XPOST 등 거부
    }
    positional.push(t);
  }

  if (positional.length !== 1) return null;
  const endpoint = positional[0];
  if (!isRelativeEndpoint(endpoint)) return null;
  if (/graphql/i.test(endpoint)) return null;
  return { endpoint, method: "GET" };
}

// 훅 입력(JSON 객체)을 받아 허용이면 hookSpecificOutput 객체, 아니면 null.
export function ghApiReadAllowOutput(hookInput) {
  if (!hookInput || typeof hookInput !== "object") return null;
  if (hookInput.tool_name !== "Bash") return null;
  const decision = decideGhApiRead(hookInput.tool_input?.command);
  if (!decision) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "RPL-309: gh api 읽기(GET) 호출만 자동 허용 (쓰기·필드·graphql은 기본 확인 창 유지)",
    },
  };
}
