// Dev AI V0.1 Open Beta 실제 DEV E2E 실행기 (RPL-547). 시나리오 정본: server/deploy/open-beta-e2e.md
// 이 파일은 시나리오를 "그대로" 따르는 실행기일 뿐이다. 기능을 켜거나 인프라를 바꾸지 않는다.
//
// 원칙
//  - 기본은 dry-run: 요청 계획만 출력하고 네트워크를 호출하지 않는다.
//  - 실제 호출은 --execute 와 설정 파일의 identityOrigin 이 모두 있을 때만 한다.
//  - 경로·Origin·요청 본문 필드는 설정 파일로만 받는다. 기본값을 두지 않는다(계약이 정한 값을 지어내지 않는다).
//  - 인증 코드와 운영자 부여 완료는 사람이 입력한다. 자동으로 얻지 않는다.
//  - 토큰·쿠키·인증 코드·비밀번호·아이디·이메일은 출력하지 않는다. 출력 직전 한 번 더 값 일치 마스킹을 한다.
//  - 결과는 PASS/FAIL/NOT_RUN 뿐이다. 실행하지 않은 단계는 PASS가 되지 않는다. 선행 미충족은 NOT_RUN(BLOCKED: ...)이다.
//  - 배포됨·활성화됨·시험 통과는 stages에 따로 낸다. 앞의 둘은 시험 통과를 뜻하지 않는다.
//  - 출시 판정은 모든 필수 단계가 실제 DEV에서 PASS일 때만 PASS다. loopback 대상(시험용 모의 서버)은 항상 HOLD다.
//
// 사용:
//   node server/deploy/scripts/open-beta-e2e.mjs --config <설정.json>                                        (dry-run)
//   node server/deploy/scripts/open-beta-e2e.mjs --config <설정.json> --execute --inputs <입력.json>          (자동 단계)
//   node server/deploy/scripts/open-beta-e2e.mjs --merge <앞 실행 결과.json> --inputs <입력.json>             (사람 단계 합치기, 네트워크 없음)
// 종료 코드: 출시 판정 PASS면 0, 그 밖(HOLD·설정 오류)은 1.

import { readFileSync, realpathSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { runAlphaSmoke } from "../alpha-smoke.mjs";

const TIMEOUT_MS = 15_000;
const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const PLACEHOLDER = /\$\{(loginId|email|password|code)\}/g;
const FULL_SHA = /^[0-9a-f]{40}$/;
// "거부됨"으로 인정하는 상태. 429(한도)·404(경로 오류)·5xx(장애)는 거부를 증명하지 않는다.
const DENY_STATUS = new Set([400, 401, 403]);
// 배포 버전을 반드시 대조할 서비스. 병합해도 자동 배포되지 않는 두 서버다. 설정에 더 적으면 그것도 대조한다.
const REQUIRED_SERVICES = ["mcp", "oauth"];

/** 시나리오 정본의 단계 목록. OPTIONAL_STEPS가 아닌 단계는 전부 PASS여야 출시 판정이 된다. */
export const STEPS = [
  ["V0", "배포된 버전이 시험 대상 커밋과 같음"],
  ["S0", "자동 점검 ON (alpha-smoke, 시작 조건)"],
  ["S1", "가입 요청"],
  ["S2", "인증 전 로그인 거부"],
  ["S3", "실제 SES 이메일 인증 (사람 단계)"],
  ["S3a", "잘못된·재사용·만료·타 계정 코드 거부"],
  ["S3b", "승인 전 로그인은 권한 없음으로 거부"],
  ["S3c", "승인 전 Claude 연결은 끝나지 않음 (사람 단계)"],
  ["S3d", "운영자 이용 권한 부여 (사람 단계)"],
  ["S4", "로그인 (쿠키 refresh, 메모리 access)"],
  ["S5", "Claude MCP OAuth 연결 (사람 단계)"],
  ["S5a", "변조 access 토큰 거부"],
  ["S5b", "토큰 갱신 후 재시작 유지"],
  ["S6", "Claude 도구 호출 1회"],
  ["S7-W", "웹 refresh 회전"],
  ["S7-M", "MCP OAuth refresh 회전"],
  ["S8-W", "웹 재사용 감지 시 family 폐기"],
  ["S8-M", "MCP 재사용 감지 시 family 폐기"],
  ["S8a-W", "웹 동시 refresh 제출"],
  ["S8a-M", "MCP 동시 refresh 제출"],
  ["S8b", "교차 경로 제출 거부"],
  ["S9a", "CSRF·Origin 거부"],
  ["S9", "로그아웃"],
  ["S10", "Dev AI에서 Claude 연결 해제"],
  ["S10a", "/revoke 경로"],
  ["S12", "Carelog·Finance 로그아웃 회귀"],
  ["S5c", "ChatGPT MCP OAuth 연결 (선택)"],
  ["S6c", "ChatGPT 도구 호출 1회 (선택)"],
  ["S10b", "Claude 해제 뒤 ChatGPT 연결 유지 (선택)"],
  ["S10c", "Dev AI에서 ChatGPT 연결 해제, Claude 연결 유지 (선택)"],
  ["S11", "운영자 권한 회수 뒤 거부 (선택)"],
];

/** 전제가 갖춰졌을 때만 하는 단계. NOT_RUN이어도 필수 범위 판정을 막지 않지만 결과에 따로 드러난다. FAIL은 막는다. */
export const OPTIONAL_STEPS = new Set(["S5c", "S6c", "S10b", "S10c", "S11"]);

/** 이 실행기가 직접 진행하는 단계. 나머지는 manual 입력이 없으면 NOT_RUN이다. */
const AUTOMATED = new Set(["V0", "S0", "S1", "S2", "S3", "S3b", "S3d", "S4", "S7-W", "S8-W", "S9a", "S9"]);

const NOT_AUTOMATED_REASON = {
  S3a: "별도 테스트 계정·만료 코드가 필요해 이 실행기가 자동화하지 않음",
  S3c: "Claude 앱에서 직접 확인(사람 단계)",
  S5: "Claude 앱 동의 화면(사람 단계)",
  S5a: "MCP access 사본이 필요(Claude 앱에서는 볼 수 없음)",
  S5b: "Claude 앱 재시작(사람 단계)",
  S5c: "ChatGPT 앱 등록·연결(사람 단계, 전제 필요)",
  S6: "Claude 도구 호출(사람 단계)",
  S6c: "ChatGPT 도구 호출(사람 단계, S5c 선행)",
  "S7-M": "MCP refresh 토큰이 필요(Claude 앱에서는 볼 수 없음)",
  "S8-M": "S7-M 선행",
  "S8a-W": "동시 요청 시험은 이 실행기가 자동화하지 않음",
  "S8a-M": "동시 요청 시험은 이 실행기가 자동화하지 않음",
  S8b: "S7-W·S7-M 양쪽 토큰이 필요",
  S10: "Dev AI 연결 해제 화면(사람 단계)",
  S10a: "MCP refresh 토큰이 필요(Claude 앱에서는 볼 수 없음)",
  S10b: "Claude·ChatGPT 둘 다 연결돼 있어야 함(전제 필요)",
  S10c: "Claude·ChatGPT 둘 다 연결돼 있어야 함(전제 필요)",
  S11: "운영자 회수 명령이 DEV에 있어야 함(전제 필요)",
  S12: "Carelog·Finance 각 서비스 로그인이 필요(이 실행기 범위 밖)",
};

/** 사람 단계의 전제. 입력 파일 prerequisites에 true가 없으면 PASS로 받지 않는다. */
const PREREQUISITES = {
  S10: "disconnectEnabled",
  S5c: "chatgptClientRegistered",
  S6c: "chatgptClientRegistered",
  S10b: "chatgptClientRegistered",
  S10c: "chatgptClientRegistered",
  S11: "operatorRevokeCli",
};

/** 사람이 직접 봐야 하는 것. 서버의 200·401만으로는 채울 수 없는 항목이다. 하나라도 빠지면 PASS로 받지 않는다. */
const OBSERVATIONS = {
  S3a: ["wrongCodeRejected", "reusedCodeRejected", "expiredCodeRejected", "otherAccountCodeRejected"],
  S3c: ["approvalPendingShown", "appNotConnected"],
  S4: ["accessNotInBrowserStorage"],
  S5: ["appConnected", "toolsListed"],
  S5a: ["tamperedAccessRejected401"],
  S5b: ["reconnectedWithoutLogin"],
  S6: ["toolResultSeen"],
  "S7-M": ["mcpRefreshRotated"],
  "S8-M": ["reusedMcpRtRejected", "familyRtRejected"],
  "S8a-W": ["concurrentSingleSuccess", "winnerRtRejectedAfter"],
  "S8a-M": ["concurrentSingleSuccess", "winnerRtRejectedAfter"],
  S8b: ["webRtRejectedAtMcp", "mcpRtRejectedAtWeb"],
  S10a: ["revokeReturned200", "revokedRtInvalidGrant", "accessDiedAtExpiry"],
  S12: ["carelogDenied", "financeDenied"],
  S5c: ["appConnected", "toolsListed"],
  S6c: ["toolResultSeen"],
  // S10·S10c의 아래 항목은 "접근 차단" 판정이다. "해제 증명"은 disconnectProof 값으로 따로 판정한다(judgeDisconnectProof). 둘 다 PASS여야 단계가 PASS다.
  S10: ["toolWorkedJustBefore", "completedShown", "accessDenied"],
  S10b: ["otherClientToolResultSeen"],
  S10c: ["toolWorkedJustBefore", "completedShown", "accessDenied", "otherClientToolResultSeen"],
  S11: ["toolWorkedJustBefore", "accessDenied", "refreshDenied", "loginDenied"],
};

/** 실행 중(--execute)에는 사람 단계와 S4 브라우저 점검의 PASS를 받지 않는다. 이 단계들은 실행 뒤 Claude 앱 등에서 하고 --merge로 적는다. */
const DEFERRED_NOTE = "실행 뒤 --merge로 적는 사람 단계(실행 중에는 PASS로 받지 않음)";

// ---------- 설정 ----------

function isLoopbackHost(h) { return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1"; }

/** 경로는 "/"로 시작하는 단일 호스트 상대 경로만 허용한다. 백슬래시·인코딩된 슬래시(%2f·%5c)·"//"·제어문자는 거부한다. */
export function isSafePath(p) {
  return p.startsWith("/") && !p.includes("//") && !p.includes("\\") && !/%2f|%5c/i.test(p) && !/[\u0000-\u001f\u007f\s]/.test(p);
}

/** 설정한 Origin 밖으로 나가는 URL이면 던진다. */
function resolveUrl(path, origin) {
  const u = new URL(path, origin);
  if (u.origin !== origin) throw new Error("요청 경로가 설정한 Origin 밖을 가리킨다");
  return u;
}

function parseOrigin(raw, name) {
  let u;
  try { u = new URL(raw); } catch { throw new Error(`${name}이 올바른 URL이 아니다`); }
  if (u.username || u.password) throw new Error(`${name}에 인증 정보를 넣지 않는다`);
  if (u.pathname !== "/" || u.search || u.hash) throw new Error(`${name}은 Origin(경로 없음)이어야 한다`);
  const loopback = isLoopbackHost(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) throw new Error(`${name}은 https여야 한다(loopback만 http 허용)`);
  return { origin: u.origin, loopback };
}

/**
 * 설정 객체를 검사한다. 기본값을 채우지 않는다. 누락은 missing 목록으로 돌려준다(dry-run은 계획에 "미설정"으로 표시).
 * 필요한 모양은 open-beta-e2e.md "실행기" 절을 본다.
 */
export function validateConfig(cfg) {
  const missing = [];
  const out = { identity: null, feOrigin: null, loopback: false, requests: {}, fields: {}, alpha: null, targetCommits: {} };
  if (cfg === null || typeof cfg !== "object") return { ok: false, missing: ["config"], config: out };
  if (typeof cfg.identityOrigin === "string" && cfg.identityOrigin) {
    const o = parseOrigin(cfg.identityOrigin, "identityOrigin");
    out.identity = o.origin; out.loopback = o.loopback;
  } else missing.push("identityOrigin");
  if (typeof cfg.feOrigin === "string" && cfg.feOrigin) out.feOrigin = parseOrigin(cfg.feOrigin, "feOrigin").origin;
  else missing.push("feOrigin");
  for (const name of ["signup", "verifyRequest", "verify", "login", "refresh", "logout"]) {
    const r = cfg.requests?.[name];
    if (r && typeof r.path === "string" && isSafePath(r.path) && typeof r.method === "string") {
      out.requests[name] = {
        method: r.method.toUpperCase(), path: r.path, body: r.body ?? null,
        okStatus: Array.isArray(r.okStatus) && r.okStatus.length ? r.okStatus : null,
      };
      if (!out.requests[name].okStatus) missing.push(`requests.${name}.okStatus`);
    } else missing.push(`requests.${name}`);
  }
  for (const f of ["accessTokenPath", "errorCodeField", "refreshCookieName", "notGrantedErrorCode"]) {
    if (typeof cfg[f] === "string" && cfg[f]) out.fields[f] = cfg[f]; else missing.push(f);
  }
  const targets = cfg.targetCommits && typeof cfg.targetCommits === "object" ? cfg.targetCommits : {};
  for (const name of new Set([...REQUIRED_SERVICES, ...Object.keys(targets)])) {
    if (typeof targets[name] === "string" && FULL_SHA.test(targets[name])) out.targetCommits[name] = targets[name];
    else missing.push(`targetCommits.${name}(40자리 SHA)`);
  }
  if (cfg.alpha && typeof cfg.alpha.mcpUrl === "string") out.alpha = { mcpUrl: cfg.alpha.mcpUrl, oauthUrl: cfg.alpha.oauthUrl ?? "", expectFlag: cfg.alpha.expectFlag ?? "on" };
  // 요청 대상 호스트는 allowedHosts에 적힌 것만 허용한다. 운영 주소를 잘못 적어도 거기로 요청이 나가지 않게 한다.
  const allowed = Array.isArray(cfg.allowedHosts) ? cfg.allowedHosts.filter((h) => typeof h === "string" && h !== "") : [];
  if (allowed.length === 0) missing.push("allowedHosts");
  const hostTargets = [["identityOrigin", cfg.identityOrigin], ["feOrigin", cfg.feOrigin], ["alpha.mcpUrl", cfg.alpha?.mcpUrl], ["alpha.oauthUrl", cfg.alpha?.oauthUrl]];
  for (const [name, raw] of hostTargets) {
    if (typeof raw !== "string" || raw === "") continue; // 빈 값은 위에서 따로 본다(oauthUrl은 선택)
    let host = null;
    try { host = new URL(raw).hostname; } catch { /* 형식 오류는 위 검사에서 나온다 */ }
    if (allowed.length && (!host || !allowed.includes(host))) missing.push(`allowedHosts에 ${name} 호스트가 없음`);
  }
  return { ok: missing.length === 0, missing, config: out };
}

// ---------- 마스킹 ----------

/** 비밀 값 집합. 출력 직전 모든 문자열에서 이 값들을 지운다(구조적으로 안 담는 것이 1차, 이것은 2차 방어). */
export class Masker {
  constructor() { this.secrets = new Set(); }
  add(v) { if (typeof v === "string" && v.length >= 4) this.secrets.add(v); }
  scrub(text) {
    let s = String(text);
    for (const v of this.secrets) s = s.split(v).join("[MASKED]");
    return s;
  }
}

const fp = (v) => createHash("sha256").update(String(v)).digest("hex").slice(0, 8); // 값 비교용 지문. 출력하지 않는다(내부 비교만).

/** 사람이 적은 메모에 이메일이나 토큰처럼 보이는 긴 값이 있으면 메모 전체를 버린다. */
function safeNote(note) {
  return /@|[A-Za-z0-9_\-.]{24,}/.test(note) || note.length > 300 ? "[메모에 이메일·긴 값이 있어 가림]" : note;
}

// ---------- HTTP 보조 ----------

function fill(template, vars, masker) {
  if (template === null || template === undefined) return undefined;
  const sub = (s) => s.replace(PLACEHOLDER, (_, k) => { const v = vars[k]; if (v === undefined) throw new Error(`입력 ${k}가 없다`); masker.add(v); return v; });
  const walk = (x) => typeof x === "string" ? sub(x) : Array.isArray(x) ? x.map(walk) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, walk(v)])) : x;
  return walk(template);
}

function getPath(obj, dotted) {
  return dotted.split(".").reduce((a, k) => (a && typeof a === "object" ? a[k] : undefined), obj);
}

function parseSetCookie(headers) {
  const list = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  return list.map((line) => {
    const parts = line.split(";").map((p) => p.trim());
    const [name, ...v] = parts[0].split("=");
    const attrs = parts.slice(1).map((p) => p.split("=")[0].toLowerCase());
    return { name, value: v.join("="), attrs };
  });
}

async function call(ctx, reqName, { headers = {}, vars = {}, cookie, bearer, origin } = {}) {
  const r = ctx.cfg.requests[reqName];
  const body = fill(r.body, vars, ctx.masker);
  const h = { accept: "application/json", ...headers };
  if (origin !== undefined && origin !== null) h.origin = origin;
  if (body !== undefined) h["content-type"] = "application/json";
  if (cookie) { ctx.masker.add(cookie.value); h.cookie = `${cookie.name}=${cookie.value}`; }
  if (bearer) { ctx.masker.add(bearer); h.authorization = `Bearer ${bearer}`; }
  let res;
  try {
    res = await ctx.fetch(resolveUrl(r.path, ctx.cfg.identity), {
      method: r.method, headers: h, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch { return { network: true, status: 0, cookies: [] }; }
  let json = null;
  try { json = await res.json(); } catch { /* 본문 없음 */ }
  const cookies = parseSetCookie(res.headers);
  for (const c of cookies) ctx.masker.add(c.value);
  const access = json ? getPath(json, ctx.cfg.fields.accessTokenPath) : undefined;
  if (typeof access === "string") ctx.masker.add(access);
  const rawCode = json ? getPath(json, ctx.cfg.fields.errorCodeField) : undefined;
  // 인증 메일 요청 응답에 인증 코드 필드가 실려 나오는지만 본다(값은 읽지도 출력하지도 않는다).
  const exposesCode = json !== null && /"(?:code|verificationCode|otp|authCode)"\s*:/i.test(JSON.stringify(json));
  return {
    exposesCode,
    status: res.status,
    errorCode: typeof rawCode === "string" && SAFE_CODE.test(rawCode) ? rawCode : null, // 오류 코드는 증거로 허용, 형식이 다르면 버린다
    hasAccess: typeof access === "string" && access.length > 0,
    access: typeof access === "string" ? access : null,
    cookies,
    cacheControl: res.headers.get("cache-control"),
  };
}

const ok = (ctx, name, resp) => !resp.network && ctx.cfg.requests[name].okStatus.includes(resp.status);
/** 거부 판정: 명시적 거부 상태이고, access도 새 refresh 쿠키도 나오지 않았다. */
const denied = (ctx, resp) => !resp.network && DENY_STATUS.has(resp.status) && !resp.hasAccess
  && !resp.cookies.some((c) => c.name === ctx.cfg.fields.refreshCookieName && c.value !== "");
const ev = (resp) => ({ status: resp.network ? "network_error" : resp.status, ...(resp.errorCode ? { errorCode: resp.errorCode } : {}) });
const pass = (evidence) => ({ status: "PASS", evidence });
const fail = (reason, evidence) => ({ status: "FAIL", reason, evidence });
const notRun = (reason) => ({ status: "NOT_RUN", reason });

// ---------- 배포 버전·사람 단계 판정 ----------

/** 배포본에서 읽은 SHA와 시험 대상 SHA를 대조한다. 읽지 못했으면 NOT_RUN, 하나라도 다르면 FAIL이다. */
export function judgeDeployed(targetCommits, deployedCommits) {
  const names = Object.keys(targetCommits ?? {});
  if (!REQUIRED_SERVICES.every((n) => names.includes(n))) return notRun("시험 대상 커밋(mcp·oauth) 설정 없음");
  const unread = names.filter((n) => typeof deployedCommits?.[n] !== "string" || !FULL_SHA.test(deployedCommits[n]));
  const differs = names.filter((n) => !unread.includes(n) && deployedCommits[n] !== targetCommits[n]);
  if (differs.length) return fail(`배포본이 시험 대상 커밋과 다름: ${differs.join(", ")}`, { differs });
  if (unread.length) return notRun(`배포본 SHA를 읽지 않음: ${unread.join(", ")}`);
  return { status: "PASS", source: "manual", evidence: { matched: names } }; // SHA는 사람이 함수 설명에서 읽어 넣은 값이다
}

const validManual = (m) => Boolean(m) && (m.status === "PASS" || m.status === "FAIL") && typeof m.note === "string" && m.note !== "";

/** 해제 증명이 필요한 단계. */
const DISCONNECT_STEPS = new Set(["S10", "S10c"]);
/** 합격이어도 직접 확인하지 않은 것. 결과에 항상 남긴다. */
const DISCONNECT_NOT_VERIFIED = ["/token 갱신 거부를 직접 확인하지 않음. 연결 폐기와 쓰지 않은 refresh 0건이면 invalid_grant라는 간접 근거는 가짜 저장소로만 확인함"];
/** 저장된 disconnectedAt은 해제 처리 시각에 이 여유(초)를 더한 값이다(server/oauth/consent-store.mjs CONSENT_DISCONNECT_SKEW_SECONDS). */
const DISCONNECT_MARKER_OFFSET_SECONDS = 10;
/** 시험자 기기와 서버의 시계 차이 허용(초). */
const CLOCK_TOLERANCE_SECONDS = 10;
const PROOF_COUNTS = ["liveGrantsBefore", "unusedTokensBefore", "liveGrantsAfter", "unusedTokensAfter"];
const PROOF_FLAGS = ["sameGrantAfter", "grantRevokedAfter", "disconnectIdChanged"];
const PROOF_TIMES = ["readBeforeAt", "startedAt", "completedAt", "readAfterAt", "grantConsentedAt", "recordedDisconnectAt"];

/**
 * 해제 증명: 같은 연결을 해제 전후로 읽은 값이 해제 기록과 맞는지 본다. 식별자는 받지 않고 개수·참거짓·시각(epoch 초)만 받는다.
 * 값이 없거나 이 연결의 해제라고 가리킬 수 없으면 NOT_RUN, "완료" 뒤에도 연결에 폐기 표식이 없으면 FAIL이다.
 */
export function judgeDisconnectProof(p) {
  const missing = [
    ...PROOF_COUNTS.filter((k) => !Number.isInteger(p?.[k]) || p[k] < 0),
    ...PROOF_FLAGS.filter((k) => typeof p?.[k] !== "boolean"),
    ...PROOF_TIMES.filter((k) => !Number.isInteger(p?.[k]) || p[k] <= 0),
  ];
  if (missing.length) return notRun(`해제 증명 값 없음: ${missing.join(", ")}`);
  if (!(p.readBeforeAt <= p.startedAt && p.startedAt <= p.completedAt && p.completedAt <= p.readAfterAt)) return notRun("시각 순서가 맞지 않음(해제 전 읽기 → 시작 → 완료 → 해제 뒤 읽기)");
  if (p.liveGrantsBefore !== 1) return notRun("해제 전에 살아 있는 연결이 정확히 1개가 아니어서 시험 연결을 특정할 수 없음");
  if (p.unusedTokensBefore < 1) return notRun("해제 전에 쓸 수 있는 토큰 기록이 없어 전후를 비교할 수 없음");
  if (!p.sameGrantAfter) return notRun("해제 뒤 읽은 연결이 해제 전 연결과 같지 않음");
  if (!p.grantRevokedAfter) return fail("완료 표시 뒤에도 연결에 폐기 표식이 없음");
  if (!p.disconnectIdChanged) return notRun("새 해제 작업 기록이 없음(다른 이유의 폐기와 구분되지 않음)");
  const actual = p.recordedDisconnectAt - DISCONNECT_MARKER_OFFSET_SECONDS;
  if (actual < p.startedAt - CLOCK_TOLERANCE_SECONDS || actual > p.completedAt + CLOCK_TOLERANCE_SECONDS) return notRun("해제 기록의 시각이 이번 해제 구간 밖임");
  if (p.grantConsentedAt > p.recordedDisconnectAt) return notRun("연결의 동의 시각이 해제 기록보다 늦음(재연결된 다른 연결)");
  if (p.liveGrantsAfter !== 0) return notRun("해제 뒤 살아 있는 연결이 있음(재연결됐으면 새로 시험한다)");
  if (p.unusedTokensAfter !== 0) return notRun("쓰지 않은 토큰 기록이 남아 있음(정리 뒤 다시 읽는다)");
  return { status: "PASS", source: "manual" };
}

/** 두 판정을 합친다. 사람이 FAIL로 적었거나 하나라도 FAIL이면 FAIL, 하나라도 NOT_RUN이면 NOT_RUN이다. 각 판정은 parts에 따로 남긴다. */
function judgeDisconnect(m, need, evidence) {
  const unseen = need.filter((k) => m.observed?.[k] !== true);
  const declaredFail = m.status === "FAIL";
  const stillWorks = declaredFail && m.observed?.toolWorkedJustBefore === true && m.observed?.completedShown === true && m.observed?.accessDenied === false;
  const parts = {
    accessBlocked: stillWorks ? fail("해제 뒤에도 앱에서 거부되지 않음") : unseen.length ? notRun(`직접 관찰하지 않은 항목: ${unseen.join(", ")}`) : { status: "PASS", source: "manual" },
    disconnectProof: judgeDisconnectProof(m.disconnectProof),
  };
  const open = Object.entries(parts).filter(([, r]) => r.status !== "PASS");
  if (!open.length && !declaredFail) return { status: "PASS", source: "manual", evidence: { ...evidence, observed: need }, parts };
  const status = declaredFail || open.some(([, r]) => r.status === "FAIL") ? "FAIL" : "NOT_RUN";
  return { status, source: "manual", reason: open.map(([k, r]) => `${k} ${r.status}: ${r.reason}`).join(" / ") || "사람이 불합격으로 적음", evidence, parts };
}

/**
 * 사람 단계 하나를 판정한다. FAIL은 전제와 상관없이 그대로 남긴다.
 * phase "execute"(--execute 중)에서는 PASS를 받지 않는다. 사람 단계는 실행 뒤에 하므로 --merge에서만 PASS가 될 수 있다.
 * phase "merge"에서 PASS는 전제·직접 관찰 항목이 모두 있어야 하고, 관찰 항목 정의가 없는 단계는 PASS가 되지 않는다.
 */
export function judgeManual(id, m, prerequisites, phase = "merge") {
  if (!validManual(m)) return notRun(NOT_AUTOMATED_REASON[id] ?? "실행되지 않음");
  const evidence = { note: safeNote(m.note) };
  if (m.status === "FAIL" && DISCONNECT_STEPS.has(id)) return judgeDisconnect(m, OBSERVATIONS[id], evidence);
  if (m.status === "FAIL") return { status: "FAIL", source: "manual", evidence };
  if (phase === "execute") return notRun(DEFERRED_NOTE);
  const need = OBSERVATIONS[id];
  if (!need) return notRun("직접 관찰 항목이 정의되지 않아 PASS로 받지 않음");
  const pre = PREREQUISITES[id];
  if (pre && prerequisites?.[pre] !== true) return notRun(`전제 미확인: prerequisites.${pre}`);
  if (DISCONNECT_STEPS.has(id)) return judgeDisconnect(m, need, evidence);
  const unseen = need.filter((k) => m.observed?.[k] !== true);
  if (unseen.length) return notRun(`직접 관찰하지 않은 항목: ${unseen.join(", ")}`);
  return { status: "PASS", source: "manual", evidence: { ...evidence, observed: need } };
}

/** 자동화하지 않은 단계에 사람 입력을 반영한다. 순서상 앞의 필수 단계가 FAIL이면 뒤 입력은 받지 않는다. */
function applyManual(results, manual, prerequisites, phase = "merge") {
  let earlierFail = null;
  for (const [id] of STEPS) {
    if (!results[id]) {
      const judged = judgeManual(id, manual?.[id], prerequisites, phase);
      results[id] = earlierFail && judged.status !== "FAIL" ? notRun(`BLOCKED: ${earlierFail} FAIL`) : judged;
    }
    if (results[id].status === "FAIL" && !earlierFail) earlierFail = id;
  }
}

/** S4의 브라우저 점검(access 저장 위치)을 합친다. HTTP 확인이 통과한 경우에만 부른다. */
function withStorageCheck(httpPass, m, phase = "merge") {
  if (validManual(m) && m.status === "FAIL") return { ...fail("브라우저 점검 FAIL", { note: safeNote(m.note) }), source: "manual" };
  if (validManual(m) && phase === "execute") return { ...notRun(DEFERRED_NOTE), evidence: httpPass.evidence, httpPassed: true };
  if (validManual(m) && m.observed?.accessNotInBrowserStorage === true) return { status: "PASS", evidence: httpPass.evidence, source: "auto+manual" };
  if (validManual(m)) return { ...notRun("HTTP 속성은 통과, 브라우저 저장소 점검의 관찰 항목(accessNotInBrowserStorage) 없음"), evidence: httpPass.evidence, httpPassed: true };
  return { ...notRun("HTTP 속성은 통과, access 저장 위치(브라우저 점검)는 manual 입력(note·observed 필수) 없음"), evidence: httpPass.evidence, httpPassed: true };
}

// ---------- 계획(dry-run) ----------

export function buildPlan(cfgResult) {
  const { config: c, missing } = cfgResult;
  const reqLine = (n) => c.requests[n] ? `${c.requests[n].method} <identity>${c.requests[n].path}` : "(요청 설정 없음)";
  const callsOf = {
    V0: () => ["사람: 배포된 함수 설명의 SHA를 입력 파일 deployedCommits에 적음"],
    S0: () => [c.alpha ? "alpha-smoke (읽기 전용)" : "(alpha 설정 없음)"],
    S1: () => [reqLine("signup")],
    S2: () => [reqLine("login")],
    S3: () => [`${reqLine("verifyRequest")} (인증 메일 요청)`, "사람: 인증 코드 입력", reqLine("verify")],
    S3b: () => [`${reqLine("login")} (승인 전)`],
    S3d: () => ["사람: 운영자 부여 완료 입력"],
    S4: () => [reqLine("login")],
    "S7-W": () => [reqLine("refresh")],
    "S8-W": () => [`${reqLine("refresh")} (사용된 RT 재사용)`, `${reqLine("refresh")} (새 RT)`],
    S9a: () => ["Origin 다름", "Origin 없음"].flatMap((w) => [`${reqLine("refresh")} (${w})`, `${reqLine("logout")} (${w})`]),
    S9: () => [reqLine("logout"), reqLine("refresh")],
  };
  const plan = STEPS.map(([id, title]) => ({
    id, title, optional: OPTIONAL_STEPS.has(id), automated: AUTOMATED.has(id), calls: callsOf[id]?.() ?? [],
    ...(AUTOMATED.has(id) ? {} : { reason: NOT_AUTOMATED_REASON[id] }),
    ...(PREREQUISITES[id] ? { prerequisite: PREREQUISITES[id] } : {}),
    ...(OBSERVATIONS[id] ? { observe: OBSERVATIONS[id] } : {}),
    ...(DISCONNECT_STEPS.has(id) ? { disconnectProof: [...PROOF_COUNTS, ...PROOF_FLAGS, ...PROOF_TIMES] } : {}),
  }));
  return { mode: "dry-run", network: false, missingConfig: missing, plan };
}

// ---------- 실행 ----------

/**
 * @param cfgResult validateConfig 결과(ok여야 한다)
 * @param deps { fetch, masker, getHumanInput("code"|"granted")->string|undefined, secrets:{loginId,email,password}, deployedCommits, manual, prerequisites }
 */
export async function runE2E(cfgResult, deps) {
  const ctx = { cfg: cfgResult.config, fetch: deps.fetch ?? globalThis.fetch, masker: deps.masker ?? new Masker() };
  const { loginId, email, password } = deps.secrets ?? {};
  for (const v of [loginId, email, password]) ctx.masker.add(v);
  const vars = { loginId, email, password };
  const results = {};
  let blocker = null;
  const manual = deps.manual ?? {};
  const loginForLogout = { cookie: null, access: null };

  const record = (id, r) => { results[id] = r; if (r.status === "FAIL" && !blocker) blocker = id; };
  const blockedMsg = () => `BLOCKED: ${blocker} ${results[blocker].status === "FAIL" ? "FAIL" : "PASS 아님"}`;
  const guard = (id) => { if (blocker) { results[id] = notRun(blockedMsg()); return true; } return false; };
  // 시작 조건·순서 조건: PASS가 아니면(NOT_RUN 포함) 뒤 단계를 호출하지 않는다.
  const mustPass = (id) => { if (results[id].status !== "PASS" && !blocker) blocker = id; };

  // V0 배포 버전. 다른 버전을 시험하지 않도록 네트워크 호출 전에 막는다.
  record("V0", judgeDeployed(ctx.cfg.targetCommits, deps.deployedCommits));
  mustPass("V0");

  // S0
  if (!guard("S0")) {
    if (ctx.cfg.alpha) {
      try {
        const rs = await (deps.runSmoke ?? runAlphaSmoke)({ ALPHA_MCP_URL: ctx.cfg.alpha.mcpUrl, ALPHA_OAUTH_URL: ctx.cfg.alpha.oauthUrl, ALPHA_EXPECT_FLAG: ctx.cfg.alpha.expectFlag }, ctx.fetch);
        const n = (s) => rs.filter((x) => x.status === s).length;
        const evd = { pass: n("PASS"), fail: n("FAIL"), notRun: n("NOT_RUN") };
        record("S0", n("FAIL") > 0 ? fail("smoke 항목 FAIL", evd) : n("PASS") === 0 ? notRun("smoke PASS 항목 0건") : n("NOT_RUN") > 0 ? notRun("smoke 일부 NOT_RUN(OAuth 주소 누락 등)") : ctx.cfg.alpha.expectFlag !== "on" ? notRun("expectFlag가 on이 아님(기준선 점검일 뿐)") : pass(evd));
      } catch { record("S0", fail("smoke 설정 오류", {})); }
    } else record("S0", notRun("alpha 설정 없음"));
    mustPass("S0");
  }

  // S1 가입
  if (!guard("S1")) {
    const r = await call(ctx, "signup", { vars, origin: ctx.cfg.feOrigin });
    const opened = r.hasAccess || r.cookies.some((c) => c.name === ctx.cfg.fields.refreshCookieName && c.value !== "");
    record("S1", ok(ctx, "signup", r) && !opened ? pass(ev(r)) : fail(opened ? "가입만으로 세션이 발급됨" : "가입 응답이 기대 상태가 아님", ev(r)));
  }
  // S2 인증 전 로그인 거부
  if (!guard("S2")) {
    const r = await call(ctx, "login", { vars, origin: ctx.cfg.feOrigin });
    record("S2", denied(ctx, r) ? pass(ev(r)) : fail(r.hasAccess ? "토큰이 발급됨" : "거부되지 않음", ev(r)));
  }
  // S3 사람 단계: 인증 메일 요청 → 코드 입력 → 확인. 가입 API는 메일을 보내지 않으므로 먼저 인증 메일을 요청한다(verifyRequest).
  // 코드와 실제 SES 경로 확인 서약이 모두 있어야 PASS 가능
  if (!guard("S3")) {
    const sent = await call(ctx, "verifyRequest", { vars, origin: ctx.cfg.feOrigin });
    if (!ok(ctx, "verifyRequest", sent)) record("S3", fail("인증 메일 요청 응답이 기대 상태가 아님", ev(sent)));
    else if (sent.hasAccess || sent.cookies.some((c) => c.name === ctx.cfg.fields.refreshCookieName && c.value !== "")) record("S3", fail("인증 메일 요청만으로 세션이 발급됨", ev(sent)));
    else if (sent.exposesCode) record("S3", fail("인증 메일 요청 응답에 인증 코드 필드가 노출됨", ev(sent)));
    else {
      const code = await deps.getHumanInput?.("code");
      if (!code) record("S3", notRun("인증 코드 입력 없음(사람 단계)"));
      else {
        ctx.masker.add(code);
        // 이 코드가 실제 수신함의 메일인지 사람에게 묻는다. 기본은 아니오이고, "yes"만 서약으로 본다.
        // 아니오면 코드를 제출하지 않는다(시험용 우회 경로의 코드를 실제 경로 시험으로 세지 않는다).
        const real = (await deps.getHumanInput?.("sesReal")) === "yes";
        if (!real) record("S3", notRun("실제 SES 수신함 메일로 받았다는 서약이 없어(답이 yes가 아님) 코드를 제출하지 않음. 시험용 우회 경로는 S3 합격이 아니다"));
        else {
          const r = await call(ctx, "verify", { vars: { ...vars, code }, origin: ctx.cfg.feOrigin });
          if (!ok(ctx, "verify", r)) record("S3", fail("인증 응답이 기대 상태가 아님", ev(r)));
          else if (r.hasAccess) record("S3", fail("이메일 인증만으로 토큰이 발급됨", ev(r)));
          else record("S3", pass({ ...ev(r), requestedWith: ev(sent), sesRealAnswer: "yes" }));
        }
      }
    }
    mustPass("S3");
  }
  // S3b 승인 전 로그인: 가입·인증을 마쳐도 권한 없음 오류로 거부돼야 한다. 다른 오류(예: 비밀번호 틀림)는 이 경계를 증명하지 않는다.
  if (!guard("S3b")) {
    const r = await call(ctx, "login", { vars, origin: ctx.cfg.feOrigin });
    const good = denied(ctx, r) && r.errorCode === ctx.cfg.fields.notGrantedErrorCode;
    record("S3b", good ? pass(ev(r)) : fail(r.hasAccess ? "운영자 부여 전인데 토큰이 발급됨" : "권한 없음 오류가 아님", ev(r)));
  }
  // S3d 운영자 부여: 완료 사실만 받는다. 실제 효과는 S4 로그인 성공으로 확인한다.
  if (!guard("S3d")) {
    const answer = await deps.getHumanInput?.("granted");
    record("S3d", answer === "granted" ? { status: "PASS", source: "manual", evidence: { confirmedBy: "operator" } } : notRun("운영자 부여 완료 입력 없음(사람 단계)"));
    mustPass("S3d");
  }
  // S4 로그인
  let login = null;
  if (!guard("S4")) {
    const r = await call(ctx, "login", { vars, origin: ctx.cfg.feOrigin });
    login = r;
    const rc = r.cookies.find((c) => c.name === ctx.cfg.fields.refreshCookieName);
    const need = ["httponly", "secure", "samesite"];
    const miss = rc ? need.filter((a) => !rc.attrs.includes(a)) : need;
    const good = ok(ctx, "login", r) && r.hasAccess && rc && miss.length === 0;
    record("S4", good ? withStorageCheck(pass({ ...ev(r), refreshCookieAttrs: rc.attrs }), manual.S4, "execute") : fail(!rc ? "refresh 쿠키 없음" : miss.length ? `쿠키 속성 누락: ${miss.join(",")}` : !r.hasAccess ? "access 없음" : "로그인 응답이 기대 상태가 아님", ev(r)));
  }
  const rt1 = login ? login.cookies.find((c) => c.name === ctx.cfg.fields.refreshCookieName) : null;
  const loggedIn = Boolean(rt1);

  // S7-W 회전
  let rt2 = null;
  if (!loggedIn) results["S7-W"] = notRun(blocker ? blockedMsg() : "BLOCKED: 로그인 쿠키 없음");
  else if (!guard("S7-W")) {
    const r = await call(ctx, "refresh", { cookie: rt1, origin: ctx.cfg.feOrigin });
    rt2 = r.cookies.find((c) => c.name === ctx.cfg.fields.refreshCookieName) ?? null;
    const rotated = rt2 && fp(rt2.value) !== fp(rt1.value);
    const noStore = /no-store/i.test(r.cacheControl ?? "");
    record("S7-W", ok(ctx, "refresh", r) && r.hasAccess && rotated && noStore ? pass({ ...ev(r), cacheControl: "no-store" }) : fail(!rotated ? "RT가 회전되지 않음" : !noStore ? "Cache-Control no-store 없음" : "refresh 응답이 기대 상태가 아님", ev(r)));
  }
  // S8-W 재사용 감지
  if (!rt2) results["S8-W"] = notRun(blocker ? blockedMsg() : "BLOCKED: S7-W 미완료");
  else if (!guard("S8-W")) {
    const a = await call(ctx, "refresh", { cookie: rt1, origin: ctx.cfg.feOrigin });
    const b = await call(ctx, "refresh", { cookie: rt2, origin: ctx.cfg.feOrigin });
    const aRej = denied(ctx, a);
    const bRej = denied(ctx, b);
    record("S8-W", aRej && bRej ? pass({ reuse: ev(a), family: ev(b) }) : fail(!aRej ? "사용된 RT 재사용이 거부되지 않음" : "family의 새 RT가 거부되지 않음", { reuse: ev(a), family: ev(b) }));
  }
  // S9a: Origin이 다르거나 없는 refresh·로그아웃은 모두 거부돼야 한다. 뒤의 S9가 같은 쿠키로 정상 로그아웃해 쿠키가 살아 있었음을 보인다.
  {
    // family가 폐기된 뒤라 새 로그인이 필요하다. 이 실행기는 비밀번호 재로그인으로 새 쿠키를 얻는다.
    let s9aCookie = null; let s9aAccess = null;
    if (!blocker && loggedIn) {
      const r = await call(ctx, "login", { vars, origin: ctx.cfg.feOrigin });
      s9aCookie = r.cookies.find((c) => c.name === ctx.cfg.fields.refreshCookieName) ?? null; s9aAccess = r.access;
    }
    if (!s9aCookie) results.S9a = notRun(blocker ? blockedMsg() : "BLOCKED: 재로그인 실패 또는 선행 미완료");
    else {
      const seen = {}; const leaked = [];
      for (const [label, origin] of [["otherOrigin", "https://other-origin.invalid"], ["noOrigin", undefined]]) {
        const a = await call(ctx, "refresh", { cookie: s9aCookie, origin });
        const b = await call(ctx, "logout", { cookie: s9aCookie, bearer: s9aAccess, origin });
        seen[label] = { refresh: ev(a), logout: ev(b) };
        if (!denied(ctx, a)) leaked.push(`${label}.refresh`);
        if (!denied(ctx, b)) leaked.push(`${label}.logout`);
      }
      record("S9a", leaked.length ? fail(`거부되지 않음(Origin 경계): ${leaked.join(", ")}`, seen) : pass(seen));
      loginForLogout.cookie = s9aCookie; loginForLogout.access = s9aAccess;
    }
  }
  // S9 로그아웃 후 refresh 거부
  if (!loginForLogout.cookie) results.S9 = notRun(blocker ? blockedMsg() : "BLOCKED: 로그인 세션 없음");
  else if (!guard("S9")) {
    const lo = await call(ctx, "logout", { cookie: loginForLogout.cookie, bearer: loginForLogout.access, origin: ctx.cfg.feOrigin });
    const rf = await call(ctx, "refresh", { cookie: loginForLogout.cookie, origin: ctx.cfg.feOrigin });
    const noStore = /no-store/i.test(lo.cacheControl ?? "");
    const refreshRejected = denied(ctx, rf);
    record("S9", ok(ctx, "logout", lo) && refreshRejected && noStore ? pass({ logout: ev(lo), refreshAfter: ev(rf) }) : fail(!ok(ctx, "logout", lo) ? "로그아웃 응답이 기대 상태가 아님" : !refreshRejected ? "로그아웃 후 refresh가 거부되지 않음" : "Cache-Control no-store 없음", { logout: ev(lo), refreshAfter: ev(rf) }));
  }

  applyManual(results, manual, deps.prerequisites, "execute");
  return finalize(results, ctx);
}

/**
 * 앞 실행 결과에 사람 단계를 합친다. 네트워크를 호출하지 않고 자동 단계의 판정을 바꾸지 않는다.
 * 사람 단계는 입력 파일에 있는 것만 반영한다(입력 파일은 매번 전체를 담는다). S4는 HTTP 확인이 통과했던 경우에만 완성한다.
 */
export function mergeManual(prior, { manual = {}, prerequisites = {} } = {}) {
  const rows = Array.isArray(prior?.steps) ? prior.steps : [];
  if (prior?.mode !== "execute" || rows.length !== STEPS.length || rows.some((r, i) => r?.id !== STEPS[i][0] || !["PASS", "FAIL", "NOT_RUN"].includes(r.status))) {
    throw new Error("앞 실행 결과 파일이 이 실행기의 결과가 아니다");
  }
  const results = {};
  for (const { id, title: _title, ...rest } of rows) if (AUTOMATED.has(id)) results[id] = rest;
  if (results.S4.status === "NOT_RUN" && results.S4.httpPassed === true) results.S4 = withStorageCheck(pass(results.S4.evidence), manual.S4, "merge");
  applyManual(results, manual, prerequisites, "merge");
  return finalize(results, { cfg: { loopback: prior.loopback !== false } }); // 표시가 없으면 모의 결과로 본다
}

export function finalize(results, ctx) {
  const rows = STEPS.map(([id, title]) => ({ id, title, ...results[id], ...(DISCONNECT_STEPS.has(id) ? { notVerified: DISCONNECT_NOT_VERIFIED } : {}) }));
  const optionalNotRun = rows.filter((r) => OPTIONAL_STEPS.has(r.id) && r.status === "NOT_RUN").map((r) => r.id);
  const allPass = rows.every((r) => r.status === "PASS" || optionalNotRun.includes(r.id));
  const loopback = Boolean(ctx.cfg.loopback);
  const verdict = allPass && !loopback ? "PASS" : "HOLD";
  const counts = { PASS_auto: 0, PASS_manual: 0, FAIL: 0, NOT_RUN: 0 };
  for (const r of rows) counts[r.status === "PASS" ? ((r.source ?? "").includes("manual") ? "PASS_manual" : "PASS_auto") : r.status] += 1;
  const basis = counts.PASS_manual > 0 ? `자동 ${counts.PASS_auto}건 + 운영자 서약 ${counts.PASS_manual}건(실행기가 검증하지 않은 값 포함)` : "필수 단계 전부 자동 PASS";
  return {
    mode: "execute", loopback, counts, verdict,
    verdictReason: verdict === "PASS" ? `${basis}${optionalNotRun.length ? `. 선택 단계 미실행: ${optionalNotRun.join(", ")}` : ""}` : loopback ? "loopback(모의) 대상은 출시 판정에 쓸 수 없음" : "PASS가 아닌 필수 단계 또는 FAIL이 있음",
    // 배포됨·활성화됨은 시험 통과가 아니다. 읽는 사람이 섞지 않도록 따로 낸다.
    stages: {
      deployed: results.V0.status,
      activated: { mcpOauth: results.S0.status, disconnect: results.S10.status, chatgpt: results.S5c.status },
      tested: verdict === "PASS" ? "PASS" : counts.FAIL > 0 ? "FAIL" : "NOT_RUN",
    },
    optionalNotRun,
    steps: rows,
  };
}

// ---------- CLI ----------

function parseArgs(argv) {
  const a = { execute: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--execute") a.execute = true;
    else if (argv[i] === "--config") a.config = argv[++i];
    else if (argv[i] === "--inputs") a.inputs = argv[++i];
    else if (argv[i] === "--merge") a.merge = argv[++i];
    else throw new Error(`알 수 없는 인자: ${argv[i]}`);
  }
  if (a.merge && a.execute) throw new Error("--merge와 --execute는 함께 쓰지 않는다");
  return a;
}

/**
 * 입력 한 줄씩 질문에 답하는 리더. 줄은 한 번만 읽고 큐에 쌓아 두므로, 여러 줄이 한꺼번에 들어와도 뒤 줄이 버려지지 않는다.
 * 입력이 끝나면(EOF) 남은 질문은 undefined로 답한다(NOT_RUN으로 집계된다).
 * TTY면 입력을 화면에 되울리지 않는다. 질문 문구는 errStream에 쓴다.
 */
export function createPrompter(input, errStream = process.stderr) {
  const pending = [];
  const waiters = [];
  let ended = false;
  // 출력은 버린다(TTY 되울림 방지). 되울림은 질문 문구만 errStream에 쓴다.
  const sink = new Writable({ write(_c, _e, cb) { cb(); } });
  const rl = createInterface({ input, output: sink, terminal: Boolean(input.isTTY) });
  rl.on("line", (l) => {
    const v = l.trim();
    const w = waiters.shift();
    if (w) w(v); else pending.push(v);
  });
  rl.on("close", () => {
    ended = true;
    while (waiters.length) waiters.shift()(undefined);
  });
  return {
    ask(question) {
      errStream.write(question);
      if (pending.length) return Promise.resolve(pending.shift());
      if (ended) return Promise.resolve(undefined);
      return new Promise((resolve) => waiters.push(resolve));
    },
    close() { rl.close(); },
  };
}

const PROMPTS = {
  code: "\n[S3] 이메일로 받은 인증 코드를 입력하세요(화면에 표시되지 않습니다): ",
  granted: "\n[S3d] 먼저 Claude에서 연결을 시도해 승인 대기에서 멈추는지 확인하세요(S3c).\n그다음 운영자 부여를 마쳤으면 granted 를 입력하세요(화면에 표시되지 않습니다): ",
  sesReal: "\n[S3] 이 코드를 실제 수신함의 메일로 받았습니까? yes 또는 엔터(아니오, 기본)(화면에 표시되지 않습니다): ",
};

/** 출력 직전 문자열 값마다 마스킹을 거쳐 JSON 한 덩어리로 낸다(키는 고정 이름이라 그대로 둔다). */
export function render(obj, masker) { return JSON.stringify(obj, (_k, v) => (typeof v === "string" ? masker.scrub(v) : v), 2); }

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

export async function main(argv, env = process.env, io = { out: (s) => process.stdout.write(s + "\n"), err: (s) => process.stderr.write(s + "\n") }, fetchImpl = globalThis.fetch, extraDeps = {}) {
  const masker = new Masker();
  let args;
  try { args = parseArgs(argv); } catch (e) { io.err(e.message); return 1; }
  let inputs = {};
  if (args.inputs) {
    // 입력 파일에는 비밀번호가 들어갈 수 있다. 그룹·기타 사용자가 읽을 수 있으면 읽지 않고 멈춘다.
    try { if ((statSync(args.inputs).mode & 0o077) !== 0) { io.err("입력 파일 권한이 넓다. 본인만 읽도록 chmod 600 (또는 umask 077)으로 바꾼 뒤 다시 실행한다"); return 1; } } catch { io.err("입력 파일을 읽을 수 없다"); return 1; }
    try { inputs = readJson(args.inputs) ?? {}; } catch { io.err("입력 파일을 읽을 수 없다"); return 1; }
  }
  const loginId = inputs.loginId ?? env.OBE_LOGIN_ID;
  const email = inputs.email ?? env.OBE_EMAIL;
  const password = inputs.password ?? env.OBE_PASSWORD;
  for (const v of [loginId, email, password, inputs.code]) masker.add(v);

  if (args.merge) {
    let merged;
    try { merged = mergeManual(readJson(args.merge), inputs); } catch { io.err("앞 실행 결과 파일을 읽을 수 없거나 이 실행기의 결과가 아니다"); return 1; }
    io.out(render(merged, masker));
    return merged.verdict === "PASS" ? 0 : 1;
  }

  let raw = {};
  if (args.config) {
    try { raw = readJson(args.config); } catch { io.err("설정 파일을 읽을 수 없다"); return 1; }
  }
  let cfgResult;
  try { cfgResult = validateConfig(raw); } catch (e) { io.err(e.message); return 1; }

  if (!args.execute) {
    io.out(render(buildPlan(cfgResult), masker));
    io.err("dry-run: 네트워크를 호출하지 않았다. 실제 실행은 --execute 가 필요하다.");
    return 1; // 실행하지 않았으므로 출시 판정 PASS가 아니다
  }
  if (!cfgResult.ok) { io.err(`설정 누락: ${cfgResult.missing.join(", ")}`); return 1; }
  if (!loginId || !email || !password) { io.err("테스트 계정 loginId·email·password가 필요하다(입력 파일 또는 OBE_LOGIN_ID·OBE_EMAIL·OBE_PASSWORD). 실제 개인 이메일을 쓰지 않는다."); return 1; }

  // 인증 코드는 가입 뒤에 오고, 운영자 부여는 S3b 뒤에 해야 한다. 둘 다 실행 중에 묻는다.
  // 표준 입력은 실제로 질문이 필요할 때만 연다(입력 파일에 code가 있으면 읽지 않는다).
  let prompter = null;
  const ask = (kind) => { prompter ??= createPrompter(process.stdin); return prompter.ask(PROMPTS[kind]); };
  const getHumanInput = async (kind) => (kind === "code" && typeof inputs.code === "string" && inputs.code ? inputs.code : ask(kind));
  let result;
  try {
    result = await runE2E(cfgResult, {
      fetch: fetchImpl, masker, secrets: { loginId, email, password }, getHumanInput, deployedCommits: inputs.deployedCommits,
      manual: inputs.manual ?? {}, prerequisites: inputs.prerequisites ?? {}, ...extraDeps,
    });
  } catch { io.err("설정 오류 또는 실행 중 오류로 중단했다(상세 값은 출력하지 않는다)"); return 1; }
  finally { prompter?.close(); }
  io.out(render(result, masker));
  return result.verdict === "PASS" ? 0 : 1;
}

export function isEntrypoint(moduleUrl, argv1) {
  if (!argv1) return false;
  try { return moduleUrl === pathToFileURL(realpathSync(argv1)).href; } catch { return false; }
}

if (isEntrypoint(import.meta.url, process.argv[1])) {
  process.exitCode = 1; // 입력이 끊겨 main이 끝나지 않아도 0(PASS)으로 끝나지 않게 한다
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, () => { process.stderr.write("설정 오류\n"); process.exitCode = 1; });
}
