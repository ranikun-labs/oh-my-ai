// 베타 공개 HTTP 핸들러 (RPL-464). 기능 OFF 상태이며 Lambda 진입점에 연결하지 않는다.
//
// 입력: Lambda Function URL 형태의 event 객체. 출력: { statusCode, headers, body }.
// 저장소·기능 스위치·허용 Origin은 주입받는다. 이 파일은 환경변수를 읽지 않는다(호출 계층이 스위치 값을 넣는다).
//
// 경계:
//   - operator.mjs(Owner 작업)를 import하지 않는다(정적 테스트로 고정).
//   - 응답 본문은 public-response.mjs 변환만 쓴다.
//   - 초대 토큰: 확인(POST /beta/invite)과 수락(POST /beta/invite/accept) 모두 JSON 본문으로만 받는다. URL 쿼리·경로에는 받지 않는다. 로그·오류 메시지에 넣지 않는다.
//   - 가입 티켓은 HttpOnly; Secure; SameSite=Lax 쿠키로만 내려 보내고 본문에는 넣지 않는다.
//   - 같은 이름의 쿠키가 둘 이상 오면 거부한다.
//   - POST는 허용 Origin 밖이면 403이다(CSRF 대응). 확인·신청·수락 모두 POST다. 스위치가 OFF이면 모든 핸들러가 404이고 저장소를 호출하지 않는다.
//   - 오류 응답 본문은 하나의 일반 문구로 통일한다. 내부 사유를 노출하지 않는다.
//
// 기능별 IAM·Lambda 연결·Function URL 설정은 후속 PR의 몫이다.
import { BetaInputError } from "./common.mjs";
import { toPublicInspectResponse, toPublicSubmitResponse } from "./public-response.mjs";

export const SIGNUP_COOKIE = "beta_signup_ticket";
export const SIGNUP_COOKIE_MAX_AGE_SECONDS = 24 * 60 * 60; // common.mjs의 가입 티켓 TTL과 같은 값(Owner 채택 2026-12-14)
export const DEFAULT_MAX_BODY_BYTES = 4096;
const EMAIL_MAX_LENGTH = 254;
const GENERIC_MESSAGE = "요청을 처리할 수 없다";
const JSON_CONTENT_TYPE = /^application\/json\s*(;|$)/i;
// CORS(Owner 결정 2026-12-16 B안, Infra #97 계약). 허용 Origin은 BETA_ALLOWED_ORIGINS(쉼표 구분)에서 호출 계층이 넘긴다.
export const CORS_MAX_AGE_SECONDS = 300;
const CORS_ALLOW_METHODS = "POST";
const CORS_ALLOW_HEADERS = "content-type";
// 정확한 https Origin만 받는다: 소문자 호스트, 점 하나 이상, 와일드카드·http·끝점·경로·Punycode(xn--) 없음.
const ORIGIN_PATTERN = /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})(:[0-9]{1,5})?$/;

/** 허용 Origin 한 개를 검증한다. 형식이 맞지 않으면 던진다(설정 오류는 시작 시 바로 드러낸다). */
export function validateBetaOrigin(origin) {
  const match = typeof origin === "string" ? ORIGIN_PATTERN.exec(origin) : null;
  if (match === null) throw new Error("허용 Origin 형식이 맞지 않다");
  if (match[1].split(".").some((label) => label.startsWith("xn--"))) throw new Error("허용 Origin에 Punycode 호스트를 쓸 수 없다");
  return origin;
}

/** BETA_ALLOWED_ORIGINS 값(쉼표 구분)을 목록으로 바꾼다. 빈 값이면 빈 목록이며, 빈 목록이면 CORS 헤더를 붙이지 않는다(fail-closed). */
export function parseBetaAllowedOrigins(value) {
  if (typeof value !== "string" || value.trim() === "") return [];
  return value.split(",").map((s) => s.trim()).filter((s) => s !== "").map(validateBetaOrigin);
}

const SECURITY_HEADERS = Object.freeze({
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
});

function respond(statusCode, body, extraHeaders = {}) {
  return {
    statusCode,
    headers: { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
    body: JSON.stringify(body),
  };
}

const genericError = (statusCode) => respond(statusCode, { error: GENERIC_MESSAGE });

// Function URL 헤더 이름은 소문자이지만, 방어적으로 대소문자를 무시하고 찾는다.
function header(event, name) {
  const headers = event?.headers ?? {};
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

function methodOf(event) {
  return String(event?.requestContext?.http?.method ?? event?.httpMethod ?? "").toUpperCase();
}

// 같은 이름의 쿠키 개수를 센다. 헤더 Cookie만 본다(Function URL의 cookies 배열은 같은 값의 다른 표현이라 함께 세면 중복으로 오인한다).
// 헤더가 없을 때만 cookies 배열을 쓴다.
function cookieValues(event, name) {
  const raw = header(event, "cookie");
  let pairs;
  if (typeof raw === "string") {
    pairs = raw.split(";").map((s) => s.trim()).filter(Boolean);
  } else if (Array.isArray(event?.cookies)) {
    pairs = event.cookies.map((s) => String(s).trim()).filter(Boolean);
  } else {
    pairs = [];
  }
  return pairs
    .map((pair) => {
      const eq = pair.indexOf("=");
      return eq < 0 ? { key: pair, value: "" } : { key: pair.slice(0, eq), value: pair.slice(eq + 1) };
    })
    .filter((kv) => kv.key === name)
    .map((kv) => kv.value);
}

function originAllowed(event, allowedOrigins) {
  const origin = header(event, "origin");
  return typeof origin === "string" && allowedOrigins.has(origin);
}

// 본문을 읽는다. 크기 초과·Content-Type 불일치·JSON 파싱 실패는 상태 코드로 구분한다(본문 문구는 같다).
function parseJsonBody(event, maxBodyBytes) {
  const contentType = header(event, "content-type");
  if (typeof contentType !== "string" || !JSON_CONTENT_TYPE.test(contentType)) return { ok: false, status: 415 };
  const raw = event?.body;
  if (raw === undefined || raw === null) return { ok: false, status: 400 };
  const text = event.isBase64Encoded === true ? Buffer.from(String(raw), "base64").toString("utf8") : String(raw);
  if (Buffer.byteLength(text, "utf8") > maxBodyBytes) return { ok: false, status: 413 };
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false, status: 400 };
    return { ok: true, value };
  } catch {
    return { ok: false, status: 400 };
  }
}

// 초대 토큰은 POST 본문으로만 받는다. 쿼리에 token이 있으면 읽지도 소비하지도 않고 거부한다(확인·수락 공통 검사).
function hasTokenInQuery(event) {
  const query = event?.queryStringParameters;
  return Boolean(query) && Object.prototype.hasOwnProperty.call(query, "token");
}

function checkEmailShape(email) {
  return typeof email === "string" && email.length > 0 && email.length <= EMAIL_MAX_LENGTH;
}

export function createBetaHttpHandlers({ stores, flags, allowedOrigins = [], maxBodyBytes = DEFAULT_MAX_BODY_BYTES }) {
  if (!stores?.applicationStore || !stores?.inviteStore) throw new Error("저장소 주입이 없다");
  // 수락은 반드시 가입 예약 게이트(signup-gate.mjs)를 거친다. 게이트가 없으면 티켓을 쿠키로 내보낼 수 없다(fail-closed).
  if (typeof stores.acceptInvite !== "function") throw new Error("acceptInvite(가입 예약 게이트) 주입이 없다");
  const origins = new Set(allowedOrigins.map(validateBetaOrigin));
  const enabled = () => flags?.BETA_PUBLIC_API === true;
  const { applicationStore, inviteStore, acceptInvite } = stores;

  // CORS 헤더는 요청 Origin이 허용 목록과 정확히 일치할 때만 붙인다. 그 밖(불일치·없음·목록 없음)은 헤더 없음이다.
  const corsFor = (event) => {
    const origin = header(event, "origin");
    if (typeof origin !== "string" || !origins.has(origin)) return {};
    return {
      Vary: "Origin",
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": CORS_ALLOW_METHODS,
      "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
    };
  };
  // 정상·오류 응답 모두 같은 CORS 정책을 붙인다. 응답 본문과 상태는 바꾸지 않는다.
  const withCors = (event, res) => {
    const cors = corsFor(event);
    if (Object.keys(cors).length === 0) return res;
    return { ...res, headers: { ...res.headers, ...cors } };
  };
  // OPTIONS(사전 요청). 저장소·비즈니스 로직을 실행하지 않는다. 스위치 확인 뒤에만 호출된다.
  // 허용 Origin이면 204와 CORS 헤더, 아니면 403(헤더 없음)이다.
  const preflight = (event) => {
    const cors = corsFor(event);
    if (cors["Access-Control-Allow-Origin"] === undefined) return genericError(403);
    return {
      statusCode: 204,
      headers: { ...SECURITY_HEADERS, ...cors, "Access-Control-Max-Age": String(CORS_MAX_AGE_SECONDS) },
      body: "",
    };
  };

  /** POST /beta/apply. 신청 접수. 응답은 최초·재신청·처리 완료 모두 같은 모양이다. */
  async function handleApply(event) {
    if (!enabled()) return genericError(404);
    if (methodOf(event) === "OPTIONS") return preflight(event);
    return withCors(event, await applyPost(event));
  }

  async function applyPost(event) {
    if (!enabled()) return genericError(404);
    if (methodOf(event) !== "POST") return genericError(405);
    if (!originAllowed(event, origins)) return genericError(403);
    const parsed = parseJsonBody(event, maxBodyBytes);
    if (!parsed.ok) return genericError(parsed.status);
    const { email, name, introduction, ageConfirmed } = parsed.value;
    if (!checkEmailShape(email)) return genericError(400);
    // 만 14세 이상 자기확인(Owner 결정 RPL-464 코멘트 11629): 명시적 true만 받는다. 누락·false·"true"·1은 거부한다.
    // 생년월일·신분증·본인인증은 받지 않는다. 저장하는 것은 확인 시각뿐이다(application-store가 기록한다).
    if (ageConfirmed !== true) return genericError(400);
    try {
      const result = await applicationStore.submitApplication({ email, name, introduction, ageConfirmed: true });
      return respond(200, toPublicSubmitResponse(result));
    } catch (err) {
      if (err instanceof BetaInputError) return genericError(400);
      return genericError(500);
    }
  }

  /**
   * POST /beta/invite 확인. 토큰은 JSON 본문 {token}으로만 받는다. 쿼리의 token은 읽지 않고 400이다.
   * 상태를 바꾸지 않는다. 응답은 유효/무효 둘뿐이다. 토큰은 로그·오류 응답에 넣지 않는다.
   */
  async function handleInspect(event) {
    if (!enabled()) return genericError(404);
    if (methodOf(event) === "OPTIONS") return preflight(event);
    return withCors(event, await inspectPost(event));
  }

  async function inspectPost(event) {
    if (!enabled()) return genericError(404);
    if (methodOf(event) !== "POST") return genericError(405);
    if (!originAllowed(event, origins)) return genericError(403);
    if (hasTokenInQuery(event)) return genericError(400);
    const parsed = parseJsonBody(event, maxBodyBytes);
    if (!parsed.ok) return genericError(parsed.status);
    const token = parsed.value.token;
    try {
      const result = typeof token === "string"
        ? await inviteStore.inspectInvite({ token })
        : { ok: false, reason: "invalid" };
      return respond(200, toPublicInspectResponse(result));
    } catch {
      return genericError(500);
    }
  }

  /**
   * POST /beta/invite/accept. 초대 소비와 가입 티켓 발급. 토큰은 JSON 본문으로만 받는다(쿼리 token이면 400, 소비 없음).
   * 성공: 본문 {status:"accepted"}, 티켓은 HttpOnly 쿠키로만 간다.
   * 실패(사유 무관): 같은 일반 오류 응답 하나. 같은 이름 쿠키가 둘 이상이면 소비 전에 거부한다.
   */
  async function handleAccept(event) {
    if (!enabled()) return genericError(404);
    if (methodOf(event) === "OPTIONS") return preflight(event);
    return withCors(event, await acceptPost(event));
  }

  async function acceptPost(event) {
    if (!enabled()) return genericError(404);
    if (methodOf(event) !== "POST") return genericError(405);
    if (!originAllowed(event, origins)) return genericError(403);
    if (hasTokenInQuery(event)) return genericError(400); // 소비 전에 거부한다(쿼리 token은 읽지 않는다)
    const parsed = parseJsonBody(event, maxBodyBytes);
    if (!parsed.ok) return genericError(parsed.status);
    if (cookieValues(event, SIGNUP_COOKIE).length > 1) return genericError(400);
    const { token } = parsed.value;
    if (typeof token !== "string") return genericError(400);
    try {
      const result = await acceptInvite({ token });
      if (!result.ok) return genericError(400);
      const cookie = `${SIGNUP_COOKIE}=${result.signupTicket}; HttpOnly; Secure; SameSite=Lax; Path=/beta; Max-Age=${SIGNUP_COOKIE_MAX_AGE_SECONDS}`;
      return respond(200, { status: "accepted" }, { "Set-Cookie": cookie });
    } catch {
      return genericError(500);
    }
  }

  return { handleApply, handleInspect, handleAccept };
}
