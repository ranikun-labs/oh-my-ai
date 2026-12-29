// 요청 앞단 검사 (RPL-292 시범). Node http 어댑터와 나중의 람다 어댑터가 같은 함수를 쓴다.
//
// 입력: 요청 메타데이터 { host, origin, authorization, contentLength, sourceIp, path, method }.
//       전송 객체(req)를 받지 않으므로 람다 이벤트에서도 같은 값으로 호출할 수 있다.
// 출력: { ok: true } 또는 { ok: false, status, code, message, headers }. message는 고정 문구다.
//
// 검사 순서 (계약 remote-harness-model-policy-contract.md §3.6 "4단계 착수 전 결정 항목"):
//   Host 허용 목록 → Origin → 경로·메서드 → 크기(Content-Length) → 고정 토큰 → 요청 한도
//   본문 파싱은 이 함수 뒤의 어댑터가 한다. 거부된 요청은 본문을 읽지 않는다.
//
// 상태: 한도 카운터와 실패 카운터는 createRequestGuard가 만든 클로저에 든다. 요청마다 새로 만들면 한도가 무의미하다.
import crypto from "node:crypto";
import { PRM_PATHS } from "../oauth/protected-resource.mjs";

export const MCP_PATH = "/mcp";
// OpenAI 소유 확인 경로(RPL-605). 값 읽기는 openai-apps-challenge.mjs가 맡는다. 이 파일은 그 모듈을 import하지 않는다
// (OAuth 묶음은 이 파일 하나만 담으므로, 여기서 다른 src 파일을 가져오면 배포 묶음이 깨진다).
export const OPENAI_CHALLENGE_PATH = "/.well-known/openai-apps-challenge";
export const MAX_BODY_BYTES = 256 * 1024; // 계약 §2.5 요청 본문 최대 256 KB
export const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
export const DEFAULT_SERVER_PER_MINUTE = 30; // 계약 §3.6 시범 전체 분당 30회
export const DEFAULT_IP_PER_MINUTE = 20;     // 계약 §3.6 IP별 분당 20회 (후보, 코드 근사). 고정 토큰 모드에서만 쓴다
// OAuth 모드(RPL-667): 인증된 계정별 분당 한도. 계약 3.6절의 "사용자당 분당 30회"를 따른다.
// Open Beta 시범값(Owner 승인 2026-12-28, harness-foundation-docs DEC-218). 계약 3.6절의 기존 사용자별 값과 같다. 인스턴스 메모리 근사다.
export const DEFAULT_ACCOUNT_PER_MINUTE = 30;
// OAuth 모드 인스턴스 전체 상한. 계정 한도와 별개의 보호다. 근거(lambda-pilot.sh·verify-access.mjs):
//   동시 실행 2(RESERVED_CONCURRENCY), 인증된 요청 한 건은 저장소 읽기 최대 3회, 시간 제한 10초.
//   120회/분은 인스턴스당 2 rps, 읽기 약 6/s다. 한 계정은 계정 한도 30회만 쓸 수 있어 전체의 1/4을 넘지 못한다.
//   Open Beta 시범값(Owner 승인 2026-12-28, harness-foundation-docs DEC-218)이다. 호출량·429 응답률·비용으로 재평가한다.
export const DEFAULT_OAUTH_SERVER_PER_MINUTE = 120;
// 계정 항목 수 상한(인스턴스 메모리). 상한에 닿으면 새 계정은 거절한다. 이미 세고 있는 계정은 계속 센다.
export const DEFAULT_ACCOUNT_MAX_ENTRIES = 10_000;
const WINDOW_MS = 60_000;
const WWW_AUTHENTICATE = 'Bearer realm="oh-my-ai"';

// 토큰 면제 경로 자리. 5단계 PRM(/.well-known/...)이 생기면 여기에 넣는다. 지금은 빈 목록이다 (없는 경로를 만들지 않는다).
const DEFAULT_EXEMPT_TOKEN_PATHS = [];

function deny(status, code, message, headers = {}) {
  return { ok: false, status, code, message, headers };
}

/** Host 헤더에서 소문자 호스트명만 뽑는다. 포트는 무시한다. 해석할 수 없으면 null. */
function hostnameOf(host) {
  if (typeof host !== "string") return null;
  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** 설정으로 받은 허용 호스트명을 검사해 소문자 집합으로 만든다. 포트나 경로가 붙은 항목은 오류다. */
function normalizeAllowedHosts(list) {
  if (!Array.isArray(list)) throw new Error("allowedHosts는 문자열 배열이어야 합니다.");
  return list.map(entry => {
    if (typeof entry !== "string" || entry.length === 0) throw new Error("allowedHosts 항목은 빈 문자열이 아니어야 합니다.");
    const name = hostnameOf(entry);
    if (name === null || name !== entry.toLowerCase()) {
      throw new Error("allowedHosts 항목은 포트나 경로 없이 호스트명만 써야 합니다.");
    }
    return name;
  });
}

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest();
}

/** 한도 설정을 해석한다. false면 끈다. undefined면 시범 모드(pilotToken 있음)에서만 켠다. */
function resolveRequestLimit(requestLimit, pilotMode, externalAuth) {
  if (requestLimit === false) return null;
  const defaultServer = externalAuth ? DEFAULT_OAUTH_SERVER_PER_MINUTE : DEFAULT_SERVER_PER_MINUTE;
  if (requestLimit === undefined) {
    if (!pilotMode) return null; // 로컬 루프백 개발 구성은 기존처럼 한도 없이 동작한다.
    return {
      serverPerMinute: defaultServer, ipPerMinute: DEFAULT_IP_PER_MINUTE,
      accountPerMinute: DEFAULT_ACCOUNT_PER_MINUTE, accountMaxEntries: DEFAULT_ACCOUNT_MAX_ENTRIES, now: Date.now,
    };
  }
  const serverPerMinute = requestLimit.serverPerMinute ?? defaultServer;
  const ipPerMinute = requestLimit.ipPerMinute ?? DEFAULT_IP_PER_MINUTE;
  const accountPerMinute = requestLimit.accountPerMinute ?? DEFAULT_ACCOUNT_PER_MINUTE;
  const accountMaxEntries = requestLimit.accountMaxEntries ?? DEFAULT_ACCOUNT_MAX_ENTRIES;
  const now = requestLimit.now ?? Date.now;
  for (const value of [serverPerMinute, ipPerMinute, accountPerMinute, accountMaxEntries]) {
    if (!Number.isInteger(value) || value < 1) throw new Error("요청 한도는 1 이상의 정수여야 합니다.");
  }
  if (typeof now !== "function") throw new Error("requestLimit.now는 함수여야 합니다.");
  return { serverPerMinute, ipPerMinute, accountPerMinute, accountMaxEntries, now };
}

/**
 * 검사기를 만든다. 설정이 안전하지 않으면 만들 때 던진다 (fail closed).
 *
 * config:
 *   allowedHosts: 루프백 밖에 추가로 허용할 호스트명 배열 (기본 []). 루프백은 항상 허용한다.
 *   pilotToken: 고정 토큰 문자열. 없으면 토큰 검사를 하지 않는다.
 *   allowedOrigins: 허용할 Origin 문자열 배열 (기본 []). Origin 헤더가 없으면 통과한다.
 *   exemptTokenPaths: 토큰 검사에서 뺄 경로 목록 (기본 []).
 *   requestLimit: { serverPerMinute, ipPerMinute, accountPerMinute, accountMaxEntries, now } | false.
 *     생략하면 pilotToken 또는 externalAuth(OAuth 모드)일 때만 켠다. 설정 이름은 환경변수가 아니라 생성 옵션이다.
 *     serverPerMinute·ipPerMinute는 고정 토큰 경로(check → admit)에서 쓰고, accountPerMinute·accountMaxEntries·
 *     serverPerMinute(OAuth 기본값 120)는 인증 뒤 admitAccount에서 쓴다.
 *
 * 토큰 검사보다 뒤에 한도를 둔다. 인증 실패 요청은 한도 카운터를 건드리지 않는다.
 * 한도 카운터는 이 검사기 인스턴스 하나의 메모리에만 있다. 인스턴스마다 따로 센다.
 */
/**
 * Origin 판정(MCP·OAuth 공통). Origin 헤더가 없으면 통과하고, 있으면 허용 목록에 있어야 한다.
 * 기본 허용 목록은 빈 배열이므로 Origin이 있는 요청은 모두 거부된다.
 */
export function isOriginAllowed(origin, allowedOrigins = []) {
  return origin === undefined || allowedOrigins.includes(origin);
}

export function createRequestGuard(config = {}) {
  const configuredHosts = normalizeAllowedHosts(config.allowedHosts ?? []);
  const allowedHosts = new Set([...LOOPBACK_HOSTNAMES, ...configuredHosts]);
  const hasNonLoopbackHost = configuredHosts.some(name => !LOOPBACK_HOSTNAMES.has(name));

  // externalAuth: 토큰 검사를 호출자가 한다(OAuth Opaque 검증). 이 모드에서는 pilotToken과 함께 쓸 수 없다.
  //   check()는 호스트·오리진·경로·메서드·크기만 보고, 한도는 호출자가 인증 뒤 admitAccount()로 센다.
  const externalAuth = config.externalAuth === true;
  const pilotToken = config.pilotToken;
  if (externalAuth && pilotToken !== undefined) throw new Error("externalAuth와 pilotToken은 함께 쓸 수 없습니다 (fail closed).");
  if (pilotToken !== undefined && (typeof pilotToken !== "string" || pilotToken.length === 0)) {
    throw new Error("pilotToken은 비어 있지 않은 문자열이어야 합니다.");
  }
  // 토큰 없이 외부에 노출되는 구성을 막는다. 메시지에 설정 값은 넣지 않는다.
  if (hasNonLoopbackHost && pilotToken === undefined && !externalAuth) {
    throw new Error("루프백이 아닌 허용 호스트가 있으면 pilotToken이 필요합니다 (fail closed).");
  }
  const tokenHash = pilotToken === undefined ? null : sha256(pilotToken);

  // servesProtectedResource: MCP 호스트가 PRM 문서를 실제로 낼 때만 true다(RPL-446). 꺼져 있으면 well-known 경로는 기존처럼 404다.
  const servesProtectedResource = config.servesProtectedResource === true;
  const exemptTokenPaths = new Set(config.exemptTokenPaths ?? DEFAULT_EXEMPT_TOKEN_PATHS);
  // openaiChallenge: OpenAI 소유 확인 값(RPL-605). 문자열이면 well-known 경로를 연다. null이면 그 경로는 404다.
  const openaiChallenge = typeof config.openaiChallenge === "string" ? config.openaiChallenge : null;
  const limit = resolveRequestLimit(config.requestLimit, pilotToken !== undefined || externalAuth, externalAuth);

  // 실패 횟수만 센다. 요청마다 로그를 남기지 않는다.
  const stats = { authFailed: 0, rateLimited: 0 };
  let window = { index: -1, server: 0, perIp: new Map(), perAccount: new Map() };

  function hostAllowed(host) {
    const name = hostnameOf(host);
    return name !== null && allowedHosts.has(name);
  }

  function originAllowed(origin) {
    return isOriginAllowed(origin, config.allowedOrigins ?? []);
  }

  /** Bearer 토큰을 sha256으로 같은 길이로 만들어 상수 시간으로 비교한다. 스킴은 대소문자를 무시한다. */
  function tokenMatches(authorization) {
    const match = typeof authorization === "string" ? /^bearer\s+(\S+)\s*$/i.exec(authorization) : null;
    const candidate = match ? sha256(match[1]) : sha256("");
    const equal = crypto.timingSafeEqual(candidate, tokenHash);
    return match !== null && equal;
  }

  /** 고정 1분 창 카운터. 창이 바뀌면 전체 카운터와 IP 맵을 비운다. 서버 전체를 먼저 세므로 IP 맵 크기는 전체 한도를 넘지 않는다. */
  function checkRateLimit(sourceIp) {
    const nowMs = limit.now();
    const index = Math.floor(nowMs / WINDOW_MS);
    if (index !== window.index) window = { index, server: 0, perIp: new Map(), perAccount: new Map() };
    const retryAfter = () => String(Math.max(1, Math.ceil(((index + 1) * WINDOW_MS - nowMs) / 1000)));

    window.server += 1;
    if (window.server > limit.serverPerMinute) {
      stats.rateLimited += 1;
      return deny(429, -32002, "요청이 많아 잠시 후 다시 시도해 주세요.", { "Retry-After": retryAfter() });
    }
    const key = sourceIp ?? "";
    const count = (window.perIp.get(key) ?? 0) + 1;
    window.perIp.set(key, count);
    if (count > limit.ipPerMinute) {
      stats.rateLimited += 1;
      return deny(429, -32002, "요청이 많아 잠시 후 다시 시도해 주세요.", { "Retry-After": retryAfter() });
    }
    return null;
  }

  /**
   * OAuth 모드: 검증된 계정의 요청을 센다(RPL-667). accountId는 검증기가 돌려준 값만 쓴다.
   * count는 한 HTTP 요청이 담은 JSON-RPC 메시지 수다(묶음이면 원소 수, 단일 요청이면 1).
   * 계정 한도와 인스턴스 상한을 모두 통과할 때만 count만큼 올린다. 하나라도 넘으면 전부 거절하고 아무것도 올리지 않는다.
   * 그래서 거절된 요청은 인스턴스 상한을 쓰지 않는다. 한 계정이 인스턴스 상한의 카운터를 혼자 다 쓰지 못한다.
   * 같은 계정의 여러 연결과 IP 변화는 모두 같은 계정 카운터로 합산한다.
   */
  function admitAccount({ accountId, count = 1 } = {}) {
    if (typeof accountId !== "string" || accountId.trim() === "") {
      return deny(401, -32001, "인증이 필요합니다.", { "WWW-Authenticate": WWW_AUTHENTICATE }); // fail closed
    }
    if (!Number.isSafeInteger(count) || count < 1) {
      return deny(400, -32600, "요청 형식이 올바르지 않습니다."); // fail closed
    }
    if (limit === null) return { ok: true };
    const nowMs = limit.now();
    const index = Math.floor(nowMs / WINDOW_MS);
    if (index !== window.index) window = { index, server: 0, perIp: new Map(), perAccount: new Map() };
    const retryAfter = () => String(Math.max(1, Math.ceil(((index + 1) * WINDOW_MS - nowMs) / 1000)));
    const denied = () => {
      stats.rateLimited += 1;
      return deny(429, -32002, "요청이 많아 잠시 후 다시 시도해 주세요.", { "Retry-After": retryAfter() });
    };
    const used = window.perAccount.get(accountId) ?? 0;
    if (used + count > limit.accountPerMinute) return denied(); // 계정 한도: 인스턴스 상한은 쓰지 않는다
    // 창이 바뀌면 전체 맵이 비워지므로 만료 항목은 다음 창에서 함께 사라진다. 상한에 닿으면 새 계정만 거절한다.
    if (used === 0 && window.perAccount.size >= limit.accountMaxEntries) return denied();
    if (window.server + count > limit.serverPerMinute) return denied(); // 인스턴스 전체 보호
    window.server += count;
    window.perAccount.set(accountId, used + count);
    return { ok: true };
  }

  /**
   * 요청 한 건을 검사한다. 통과하면 { ok: true }.
   * input.contentLength는 Content-Length 헤더를 정수로 바꾼 값이다. 없으면 undefined.
   */
  function check(input) {
    if (!hostAllowed(input.host)) {
      return deny(403, -32000, "Host 헤더가 허용 목록에 없어 거부합니다.");
    }
    if (!originAllowed(input.origin)) {
      return deny(403, -32000, "허용되지 않은 Origin이어서 거부합니다.");
    }
    if (openaiChallenge !== null && input.path === OPENAI_CHALLENGE_PATH) {
      // 로그인 확인 없이 값을 돌려준다. 이번에 새로 여는 경로는 이 하나다(기존 PRM 경로도 로그인 없이 응답). 한도 카운터는 건드리지 않는다.
      if (input.method !== "GET" && input.method !== "HEAD") {
        return deny(405, -32000, "이 경로는 GET과 HEAD만 받습니다.", { Allow: "GET, HEAD" });
      }
      return { ok: true, openaiChallenge };
    }
    if (servesProtectedResource && PRM_PATHS.includes(input.path)) {
      // PRM 문서는 인증 없이 읽는다(RFC 9728). GET만 받고, 한도 카운터는 건드리지 않는다.
      if (input.method !== "GET") return deny(405, -32000, "이 경로는 GET만 받습니다.");
      return { ok: true, protectedResource: true };
    }
    if (input.path !== MCP_PATH) {
      return deny(404, -32000, "경로가 없습니다. 엔드포인트는 POST /mcp 입니다.");
    }
    if (input.method === "GET" || input.method === "DELETE") {
      // 서버가 먼저 보내는 기능과 세션이 없다 (계약 §2.3).
      return deny(405, -32000, "이 엔드포인트는 POST만 받습니다.");
    }
    if (input.method !== "POST") {
      return deny(405, -32000, "허용되지 않는 메서드입니다.");
    }
    if (typeof input.contentLength === "number" && input.contentLength > MAX_BODY_BYTES) {
      return deny(413, -32600, "요청 본문이 256 KB를 넘습니다.");
    }
    if (tokenHash !== null && !exemptTokenPaths.has(input.path)) {
      if (!tokenMatches(input.authorization)) {
        stats.authFailed += 1;
        return deny(401, -32001, "인증이 필요합니다.", { "WWW-Authenticate": WWW_AUTHENTICATE });
      }
    }
    if (externalAuth) return { ok: true }; // 한도는 인증 뒤 admitAccount()에서 계정별로 센다
    return admit(input);
  }

  /** 고정 토큰 모드의 한도(IP별). OAuth 모드는 admitAccount를 쓴다. 인증 실패 요청은 카운터를 건드리지 않는다. */
  function admit(input) {
    if (limit !== null) {
      const limited = checkRateLimit(input.sourceIp);
      if (limited) return limited;
    }
    return { ok: true };
  }

  return { check, admit, admitAccount, stats };
}
