// ohmyai devai status (RPL-661): devai 공개 주소 3곳에 GET 한 번씩 보내 응답 여부를 확인하는 읽기 전용 명령.
// 목적: 연결이 안 될 때 서비스 쪽 문제인지, 이 PC(인터넷·프록시·방화벽) 문제인지 가른다.
// 안전 경계:
//  - 주소는 이 파일에 고정한다. 환경변수·인자로 바꿀 수 없다.
//  - GET만 보낸다. 쿠키·토큰·Authorization·계정 정보를 보내지 않고, 파일·설정에 아무것도 쓰지 않는다.
//  - User-Agent는 고정 문자열이다(이용자·저장소 정보 없음). 리다이렉트는 따라가지 않는다(redirect: "manual").
//  - 요청별 시간 제한 5초, 응답 본문 상한 64 KB, 3개 병렬.
//  - 서버가 준 문자열은 출력하지 않는다(제어 문자 주입 방지). 출력은 이 파일의 고정 문구와 숫자뿐이다.
// "응답함"은 로그인이나 연결 성공을 뜻하지 않는다. 출력에 항상 그 한 줄을 붙인다.

export const SCHEMA_VERSION = 1;
export const REQUEST_TIMEOUT_MS = 5000;
export const MAX_BODY_BYTES = 64 * 1024;
export const DEVAI_OAUTH_ISSUER = "https://oauth.devai.ranikunlabs.com";
const USER_AGENT = "ohmyai-devai-status/1";

export const RESPONDED = "responded";
export const NO_RESPONSE = "no_response";
export const UNEXPECTED = "unexpected";

const STATE_TEXT = Object.freeze({
  [RESPONDED]: "응답함",
  [NO_RESPONSE]: "응답 없음",
  [UNEXPECTED]: "예상과 다름",
});

// 고정 목록. 순서는 출력 순서다.
export const DEVAI_SERVICES = Object.freeze([
  Object.freeze({
    id: "web",
    label: "웹 화면",
    url: "https://devai.ranikunlabs.com/",
    accept: "text/html",
  }),
  Object.freeze({
    id: "oauth",
    label: "로그인 연결 서버",
    url: "https://oauth.devai.ranikunlabs.com/.well-known/oauth-authorization-server",
    accept: "application/json",
  }),
  Object.freeze({
    id: "mcp",
    label: "MCP 서버",
    url: "https://mcp.devai.ranikunlabs.com/mcp",
    accept: "application/json, text/event-stream",
  }),
]);

// 본문을 읽지 않고 상태 코드만 보고 "응답함"으로 칠 코드. MCP는 인증 없이 GET 하면 401 또는 405를 돌려준다.
const MCP_RESPONDED_STATUSES = new Set([401, 405]);

async function readCapped(res, limit) {
  if (!res.body) return { text: "" };
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return { tooLarge: true };
    }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString("utf8") };
}

async function discardBody(res) {
  await res.body?.cancel?.().catch(() => {});
}

// 서비스 하나를 판정한다. 던지지 않는다(모든 실패를 결과 값으로 돌려준다).
async function checkOne(service, { fetchImpl, timeoutMs, now }) {
  const started = now();
  const result = (state, httpStatus, detail) => ({
    name: service.id,
    label: service.label,
    state,
    httpStatus,
    ms: Math.max(0, now() - started),
    detail,
  });

  let res;
  try {
    res = await fetchImpl(service.url, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": USER_AGENT, Accept: service.accept },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    return result(NO_RESPONSE, null, timedOut ? "시간 초과" : "연결 실패");
  }

  try {
    const status = typeof res?.status === "number" ? res.status : 0;
    if (status >= 300 && status < 400) {
      await discardBody(res);
      return result(UNEXPECTED, status, "리다이렉트 응답(따라가지 않음)");
    }

    if (service.id === "mcp") {
      await discardBody(res);
      if (MCP_RESPONDED_STATUSES.has(status)) return result(RESPONDED, status, "");
      return result(UNEXPECTED, status, "예상과 다른 상태 코드");
    }

    if (status !== 200) {
      await discardBody(res);
      return result(UNEXPECTED, status, "예상과 다른 상태 코드");
    }

    if (service.id === "web") {
      const type = res.headers?.get?.("content-type") || "";
      if (!/^text\/html\b/i.test(type.trim())) {
        await discardBody(res);
        return result(UNEXPECTED, status, "HTML이 아님");
      }
      const body = await readCapped(res, MAX_BODY_BYTES);
      if (body.tooLarge) return result(UNEXPECTED, status, "응답 크기 상한 초과");
      if (!/<html[\s>]/i.test(body.text)) return result(UNEXPECTED, status, "HTML이 아님");
      return result(RESPONDED, status, "");
    }

    // oauth: JSON이고 issuer가 고정 값과 정확히 같아야 한다.
    const body = await readCapped(res, MAX_BODY_BYTES);
    if (body.tooLarge) return result(UNEXPECTED, status, "응답 크기 상한 초과");
    let data;
    try {
      data = JSON.parse(body.text);
    } catch {
      return result(UNEXPECTED, status, "JSON이 아님");
    }
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      return result(UNEXPECTED, status, "JSON이 아님");
    }
    if (data.issuer !== DEVAI_OAUTH_ISSUER) return result(UNEXPECTED, status, "issuer 불일치");
    return result(RESPONDED, status, "");
  } catch (error) {
    // 본문을 읽는 도중 끊기거나 시간이 지난 경우는 응답 없음으로 본다.
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    return result(NO_RESPONSE, null, timedOut ? "시간 초과" : "연결 실패");
  }
}

// 3곳을 병렬로 확인한다. 반환값에 label·detail 이 있지만 JSON 출력에는 넣지 않는다.
export async function checkDevaiServices({
  fetchImpl = globalThis.fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  const checkedAt = new Date(now()).toISOString();
  const services = await Promise.all(
    DEVAI_SERVICES.map(service => checkOne(service, { fetchImpl, timeoutMs, now })),
  );
  return { schemaVersion: SCHEMA_VERSION, checkedAt, services };
}

export function devaiExitCode(result) {
  return result.services.every(service => service.state === RESPONDED) ? 0 : 1;
}

// --json 출력: 안정된 필드만. 고정 키 순서.
export function toDevaiJson(result) {
  return {
    schemaVersion: result.schemaVersion,
    checkedAt: result.checkedAt,
    services: result.services.map(({ name, state, httpStatus, ms }) => ({ name, state, httpStatus, ms })),
  };
}

export function formatDevaiText(result) {
  const lines = [`devai 연결 확인 (${result.checkedAt}, 읽기 전용)`];
  for (const service of result.services) {
    // 응답함일 때는 상태 문구가 곧 사유라 세부 사유를 따로 붙이지 않는다.
    const parts = [];
    if (service.httpStatus !== null) parts.push(`HTTP ${service.httpStatus}`);
    if (service.state !== RESPONDED) parts.push(service.detail);
    parts.push(`${service.ms} ms`);
    lines.push(`- ${service.label}: ${STATE_TEXT[service.state]} (${parts.join(", ")})`);
  }
  const states = result.services.map(service => service.state);
  if (states.every(state => state === NO_RESPONSE)) {
    // 셋 다 무응답이면 이 PC의 인터넷 연결이 먼저 의심된다.
    lines.push("인터넷 연결을 먼저 확인하세요. 세 곳 모두 응답이 없습니다. 이 PC가 인터넷에 연결되어 있는지 확인한 뒤 다시 실행하세요.");
  } else if (states.includes(NO_RESPONSE)) {
    lines.push("해당 서비스 문제일 수 있음. 계속되면 이 PC의 방화벽·프록시 확인.");
  }
  if (states.includes(UNEXPECTED)) {
    lines.push("예상과 다름 항목은 서비스 쪽 문제일 수 있습니다. 잠시 뒤 다시 확인하세요.");
  }
  lines.push("주의: '응답함'은 로그인이나 연결 성공을 뜻하지 않습니다.");
  return lines.join("\n");
}

export const DEVAI_USAGE = "usage: ohmyai devai status [--json]";

// 반환: { json: boolean } 또는 null(잘못된 인자).
export function parseDevaiArgs(args) {
  if (args[0] !== "status") return null;
  const rest = args.slice(1);
  if (rest.length === 0) return { json: false };
  if (rest.length === 1 && rest[0] === "--json") return { json: true };
  return null;
}

// 반환: 종료 코드. 0 모두 응답, 1 하나라도 아님, 2 잘못된 인자.
export async function runDevaiStatus(args, io = {}) {
  const out = io.out || (line => process.stdout.write(`${line}\n`));
  const err = io.err || (line => process.stderr.write(`${line}\n`));
  const parsed = parseDevaiArgs(args);
  if (!parsed) {
    err(DEVAI_USAGE);
    return 2;
  }
  const result = await checkDevaiServices(io);
  if (parsed.json) out(JSON.stringify(toDevaiJson(result)));
  else out(formatDevaiText(result));
  return devaiExitCode(result);
}
