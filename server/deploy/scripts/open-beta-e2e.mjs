// Dev AI V0.1 Open Beta 실제 DEV E2E 실행기 (RPL-547). 시나리오 정본: server/deploy/open-beta-e2e.md
// 이 파일은 시나리오를 "그대로" 따르는 실행기일 뿐이다. 기능을 켜거나 인프라를 바꾸지 않는다.
//
// 원칙
//  - 기본은 dry-run: 요청 계획만 출력하고 네트워크를 호출하지 않는다.
//  - 실제 호출은 --execute 와 설정 파일의 identityOrigin 이 모두 있을 때만 한다.
//  - 경로·Origin·요청 본문 필드는 설정 파일로만 받는다. 기본값을 두지 않는다(계약이 정한 값을 지어내지 않는다).
//  - 인증 코드는 사람이 입력한다(프롬프트 또는 입력 파일). 자동으로 얻지 않는다.
//  - 토큰·쿠키·인증 코드·비밀번호는 출력하지 않는다. 출력 직전 한 번 더 값 일치 마스킹을 한다.
//  - 결과는 PASS/FAIL/NOT_RUN 뿐이다. 실행하지 않은 단계는 PASS가 되지 않는다. 선행 실패는 NOT_RUN(BLOCKED: ...)이다.
//  - 출시 판정은 모든 필수 단계가 실제 DEV에서 PASS일 때만 PASS다. loopback 대상(시험용 모의 서버)은 항상 HOLD다.
//  - Health/smoke(S0) 성공은 로그인·E2E 성공이 아니다. S0은 시작 조건일 뿐 다른 단계를 PASS로 만들지 않는다.
//
// 사용:
//   node server/deploy/scripts/open-beta-e2e.mjs --config <설정.json>                 (dry-run)
//   node server/deploy/scripts/open-beta-e2e.mjs --config <설정.json> --execute [--inputs <입력.json>]
// 종료 코드: 출시 판정 PASS면 0, 그 밖(HOLD·설정 오류)은 1.

import { readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { runAlphaSmoke } from "../alpha-smoke.mjs";

const TIMEOUT_MS = 15_000;
const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const PLACEHOLDER = /\$\{(email|password|code)\}/g;

/** 시나리오 정본의 필수 단계 목록. required=false 단계는 없다(필수 전부 PASS여야 출시 판정). */
export const STEPS = [
  ["S0", "자동 점검 ON (alpha-smoke, 시작 조건)"],
  ["S1", "가입 요청"],
  ["S2", "인증 전 로그인 거부"],
  ["S3", "실제 SES 이메일 인증 (사람 단계)"],
  ["S3a", "잘못된·재사용·만료·타 계정 코드 거부"],
  ["S4", "로그인 (쿠키 refresh, 메모리 access)"],
  ["S5", "Claude MCP OAuth 연결 (사람 단계)"],
  ["S5a", "변조 access 토큰 거부"],
  ["S5b", "토큰 갱신 후 재시작 유지"],
  ["S6", "도구 호출 1회"],
  ["S7-W", "웹 refresh 회전"],
  ["S7-M", "MCP OAuth refresh 회전"],
  ["S8-W", "웹 재사용 감지 시 family 폐기"],
  ["S8-M", "MCP 재사용 감지 시 family 폐기"],
  ["S8a-W", "웹 동시 refresh 제출"],
  ["S8a-M", "MCP 동시 refresh 제출"],
  ["S8b", "교차 경로 제출 거부"],
  ["S9a", "CSRF·Origin 거부"],
  ["S9", "로그아웃"],
  ["S10", "Claude 커넥터 연결 해제"],
  ["S10a", "/revoke 경로"],
  ["S11", "회수 후 로그인·refresh 거부"],
  ["S12", "Carelog·Finance 로그아웃 회귀"],
];

/** 이 실행기가 HTTP로 직접 판정하는 단계. 나머지는 manual 입력이 없으면 NOT_RUN이다. */
const AUTOMATED = new Set(["S0", "S1", "S2", "S3", "S4", "S7-W", "S8-W", "S9a", "S9"]);

const NOT_AUTOMATED_REASON = {
  S3a: "별도 테스트 계정·만료 코드가 필요해 이 실행기가 자동화하지 않음",
  S5: "Claude 앱 동의 화면(사람 단계)",
  S5a: "S5의 MCP access 사본이 필요(사람 단계 선행)",
  S5b: "Claude 앱 재시작(사람 단계)",
  S6: "Claude 도구 호출(사람 단계)",
  "S7-M": "S5의 MCP refresh 토큰이 필요(사람 단계 선행)",
  "S8-M": "S7-M 선행",
  "S8a-W": "동시 요청 시험은 이 실행기가 자동화하지 않음",
  "S8a-M": "동시 요청 시험은 이 실행기가 자동화하지 않음",
  S8b: "S7-W·S7-M 양쪽 토큰이 필요",
  S10: "Claude 커넥터 제거(사람 단계)",
  S10a: "계약 #119 발효 후에만 실행(발효 확인은 사람)",
  S11: "회수(REVOKE) 실행이 선행되어야 함(사람 단계)",
  S12: "Carelog·Finance 각 서비스 로그인이 필요(이 실행기 범위 밖)",
};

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
 * 필요한 모양은 README(open-beta-e2e.md "실행기" 절)를 본다.
 */
export function validateConfig(cfg) {
  const missing = [];
  const out = { identity: null, feOrigin: null, loopback: false, requests: {}, fields: {}, alpha: null };
  if (cfg === null || typeof cfg !== "object") return { ok: false, missing: ["config"], config: out };
  if (typeof cfg.identityOrigin === "string" && cfg.identityOrigin) {
    const o = parseOrigin(cfg.identityOrigin, "identityOrigin");
    out.identity = o.origin; out.loopback = o.loopback;
  } else missing.push("identityOrigin");
  if (typeof cfg.feOrigin === "string" && cfg.feOrigin) out.feOrigin = parseOrigin(cfg.feOrigin, "feOrigin").origin;
  else missing.push("feOrigin");
  for (const name of ["signup", "verify", "login", "refresh", "logout"]) {
    const r = cfg.requests?.[name];
    if (r && typeof r.path === "string" && isSafePath(r.path) && typeof r.method === "string") {
      out.requests[name] = {
        method: r.method.toUpperCase(), path: r.path, body: r.body ?? null,
        okStatus: Array.isArray(r.okStatus) && r.okStatus.length ? r.okStatus : null,
      };
      if (!out.requests[name].okStatus) missing.push(`requests.${name}.okStatus`);
    } else missing.push(`requests.${name}`);
  }
  for (const f of ["accessTokenPath", "errorCodeField", "refreshCookieName"]) {
    if (typeof cfg[f] === "string" && cfg[f]) out.fields[f] = cfg[f]; else missing.push(f);
  }
  if (cfg.alpha && typeof cfg.alpha.mcpUrl === "string") out.alpha = { mcpUrl: cfg.alpha.mcpUrl, oauthUrl: cfg.alpha.oauthUrl ?? "", expectFlag: cfg.alpha.expectFlag ?? "on" };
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
  } catch { return { network: true, status: 0 }; }
  let json = null;
  try { json = await res.json(); } catch { /* 본문 없음 */ }
  const cookies = parseSetCookie(res.headers);
  for (const c of cookies) ctx.masker.add(c.value);
  const access = json ? getPath(json, ctx.cfg.fields.accessTokenPath) : undefined;
  if (typeof access === "string") ctx.masker.add(access);
  const rawCode = json ? getPath(json, ctx.cfg.fields.errorCodeField) : undefined;
  return {
    status: res.status,
    errorCode: typeof rawCode === "string" && SAFE_CODE.test(rawCode) ? rawCode : null, // 오류 코드는 증거로 허용, 형식이 다르면 버린다
    hasAccess: typeof access === "string" && access.length > 0,
    access: typeof access === "string" ? access : null,
    cookies,
    cacheControl: res.headers.get("cache-control"),
  };
}

const ok = (ctx, name, resp) => !resp.network && ctx.cfg.requests[name].okStatus.includes(resp.status);
const ev = (resp) => ({ status: resp.network ? "network_error" : resp.status, ...(resp.errorCode ? { errorCode: resp.errorCode } : {}) });
const pass = (evidence) => ({ status: "PASS", evidence });
const fail = (reason, evidence) => ({ status: "FAIL", reason, evidence });
const notRun = (reason) => ({ status: "NOT_RUN", reason });

// ---------- 계획(dry-run) ----------

export function buildPlan(cfgResult) {
  const { config: c, missing } = cfgResult;
  const reqLine = (n) => c.requests[n] ? `${c.requests[n].method} <identity>${c.requests[n].path}` : "(요청 설정 없음)";
  const plan = STEPS.map(([id, title]) => {
    let calls = [];
    if (id === "S0") calls = [c.alpha ? "alpha-smoke (읽기 전용)" : "(alpha 설정 없음)"];
    if (id === "S1") calls = [reqLine("signup")];
    if (id === "S2") calls = [reqLine("login")];
    if (id === "S3") calls = ["사람: 인증 코드 입력(프롬프트 또는 입력 파일)", reqLine("verify")];
    if (id === "S4") calls = [reqLine("login")];
    if (id === "S7-W") calls = [reqLine("refresh")];
    if (id === "S8-W") calls = [`${reqLine("refresh")} (사용된 RT 재사용)`, `${reqLine("refresh")} (새 RT)`];
    if (id === "S9a") calls = [`${reqLine("refresh")} (Origin 다름)`, `${reqLine("logout")} (Origin 다름)`];
    if (id === "S9") calls = [reqLine("logout"), reqLine("refresh")];
    return { id, title, automated: AUTOMATED.has(id), calls, ...(AUTOMATED.has(id) ? {} : { reason: NOT_AUTOMATED_REASON[id] }) };
  });
  return { mode: "dry-run", network: false, missingConfig: missing, plan };
}

// ---------- 실행 ----------

/**
 * @param cfgResult validateConfig 결과(ok여야 한다)
 * @param deps { fetch, masker, getHumanInput(kind)->string|undefined, secrets:{email,password}, manual }
 */
export async function runE2E(cfgResult, deps) {
  const ctx = { cfg: cfgResult.config, fetch: deps.fetch ?? globalThis.fetch, masker: deps.masker ?? new Masker() };
  const { email, password } = deps.secrets ?? {};
  ctx.masker.add(password);
  const vars = { email, password };
  const results = {};
  let blocker = null;
  const manual = deps.manual ?? {};
  const loginForLogout = { cookie: null, access: null };

  const record = (id, r) => { results[id] = r; if (r.status === "FAIL" && !blocker) blocker = id; };
  const blockedMsg = () => (blocker === "S0" && results.S0.status !== "FAIL" ? "BLOCKED: S0 PASS 아님" : `BLOCKED: ${blocker} FAIL`);
  const guard = (id) => { if (blocker) { results[id] = notRun(blockedMsg()); return true; } return false; };

  // S0
  if (ctx.cfg.alpha) {
    try {
      const rs = await (deps.runSmoke ?? runAlphaSmoke)({ ALPHA_MCP_URL: ctx.cfg.alpha.mcpUrl, ALPHA_OAUTH_URL: ctx.cfg.alpha.oauthUrl, ALPHA_EXPECT_FLAG: ctx.cfg.alpha.expectFlag }, ctx.fetch);
      const n = (s) => rs.filter((x) => x.status === s).length;
      const evd = { pass: n("PASS"), fail: n("FAIL"), notRun: n("NOT_RUN") };
      record("S0", n("FAIL") > 0 ? fail("smoke 항목 FAIL", evd) : n("PASS") === 0 ? notRun("smoke PASS 항목 0건") : n("NOT_RUN") > 0 ? notRun("smoke 일부 NOT_RUN(OAuth 주소 누락 등)") : pass(evd));
    } catch { record("S0", fail("smoke 설정 오류", {})); }
  } else record("S0", notRun("alpha 설정 없음"));
  // S0이 PASS가 아니면(FAIL이든 NOT_RUN이든) 시작 조건 미충족이다. S1 이후는 호출하지 않는다.
  if (results.S0.status !== "PASS" && !blocker) blocker = "S0";

  // S1 가입
  if (!guard("S1")) {
    const r = await call(ctx, "signup", { vars, origin: ctx.cfg.feOrigin });
    record("S1", ok(ctx, "signup", r) ? pass(ev(r)) : fail("가입 응답이 기대 상태가 아님", ev(r)));
  }
  // S2 인증 전 로그인 거부: 거부(비-ok)이고 access 없음이어야 한다
  if (!guard("S2")) {
    const r = await call(ctx, "login", { vars, origin: ctx.cfg.feOrigin });
    const rejected = !r.network && !ok(ctx, "login", r) && r.status >= 400 && r.status < 500 && !r.hasAccess;
    record("S2", rejected ? pass(ev(r)) : fail(r.hasAccess ? "토큰이 발급됨" : "거부되지 않음", ev(r)));
  }
  // S3 사람 단계: 코드 + 실제 SES 경로 확인 서약이 모두 있어야 PASS 가능
  let s3Done = false;
  if (!guard("S3")) {
    const attested = deps.attest?.sesRealPath === true;
    const code = await deps.getHumanInput?.("code");
    if (!code) record("S3", notRun("인증 코드 입력 없음(사람 단계)"));
    else {
      ctx.masker.add(code);
      const r = await call(ctx, "verify", { vars: { ...vars, code }, origin: ctx.cfg.feOrigin });
      if (!ok(ctx, "verify", r)) record("S3", fail("인증 응답이 기대 상태가 아님", ev(r)));
      else if (!attested) record("S3", notRun("HTTP는 성공했으나 실제 SES 경로(시험 Adapter 아님) 확인 서약 없음"));
      else { record("S3", pass(ev(r))); s3Done = true; }
    }
  }
  // S4 로그인
  let login = null;
  if (!blocker && !s3Done) results.S4 = notRun("BLOCKED: S3가 PASS가 아님");
  else if (!guard("S4")) {
    const r = await call(ctx, "login", { vars, origin: ctx.cfg.feOrigin });
    login = r;
    const rc = r.cookies.find((c) => c.name === ctx.cfg.fields.refreshCookieName);
    const need = ["httponly", "secure", "samesite"];
    const miss = rc ? need.filter((a) => !rc.attrs.includes(a)) : need;
    const good = ok(ctx, "login", r) && r.hasAccess && rc && miss.length === 0;
    record("S4", good ? pass({ ...ev(r), refreshCookieAttrs: rc.attrs }) : fail(!rc ? "refresh 쿠키 없음" : miss.length ? `쿠키 속성 누락: ${miss.join(",")}` : !r.hasAccess ? "access 없음" : "로그인 응답이 기대 상태가 아님", ev(r)));
    // access의 저장 위치(JS 저장소)는 브라우저 점검이라 이 실행기가 판정하지 않는다 → S4는 PASS여도 manual S4-storage 입력 필요
    if (results.S4.status === "PASS") {
      if (manual.S4?.status === "PASS" && typeof manual.S4.note === "string" && manual.S4.note) results.S4 = { ...results.S4, source: "auto+manual" };
      else results.S4 = notRun("HTTP 속성은 통과, access 저장 위치(브라우저 점검)는 manual 입력(note 필수) 없음");
    }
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
    const aRej = !a.network && !ok(ctx, "refresh", a) && !a.hasAccess;
    const bRej = !b.network && !ok(ctx, "refresh", b) && !b.hasAccess;
    record("S8-W", aRej && bRej ? pass({ reuse: ev(a), family: ev(b) }) : fail(!aRej ? "사용된 RT 재사용이 통과" : "family의 새 RT가 통과", { reuse: ev(a), family: ev(b) }));
  }
  // S9a: 확정 항목(다른 Origin)만 판정. 2~4번은 UNKNOWN이므로 단계는 PASS가 될 수 없다.
  {
    // family가 폐기된 뒤라 새 로그인이 필요하다. 이 실행기는 비밀번호 재로그인으로 새 쿠키를 얻는다.
    let s9aCookie = null; let s9aAccess = null;
    if (!blocker && loggedIn) {
      const r = await call(ctx, "login", { vars, origin: ctx.cfg.feOrigin });
      s9aCookie = r.cookies.find((c) => c.name === ctx.cfg.fields.refreshCookieName) ?? null; s9aAccess = r.access;
    }
    if (!s9aCookie) results.S9a = notRun(blocker ? blockedMsg() : "BLOCKED: 재로그인 실패 또는 선행 미완료");
    else {
      const bad = "https://other-origin.invalid";
      const a = await call(ctx, "refresh", { cookie: s9aCookie, origin: bad });
      const b = await call(ctx, "logout", { cookie: s9aCookie, bearer: s9aAccess, origin: bad });
      const rejected = (x, n) => !x.network && !ok(ctx, n, x);
      if (!rejected(a, "refresh") || !rejected(b, "logout")) record("S9a", fail("다른 Origin 요청이 통과(Origin 경계 위반)", { refresh: ev(a), logout: ev(b) }));
      else results.S9a = { status: "NOT_RUN", reason: "1번(다른 Origin) 거부는 관측됨. 2~4번은 계약 미확정(UNKNOWN)이라 단계 PASS 불가", evidence: { refresh: ev(a), logout: ev(b), unknownCases: [2, 3, 4] } };
      // 쿠키를 서버가 갱신하지 않았는지는 위 거부로 간접 확인할 뿐이다.
      loginForLogout.cookie = s9aCookie; loginForLogout.access = s9aAccess;
    }
  }
  // S9 로그아웃 후 refresh 거부
  if (!loginForLogout.cookie) results.S9 = notRun(blocker ? blockedMsg() : "BLOCKED: 로그인 세션 없음");
  else if (!guard("S9")) {
    const lo = await call(ctx, "logout", { cookie: loginForLogout.cookie, bearer: loginForLogout.access, origin: ctx.cfg.feOrigin });
    const rf = await call(ctx, "refresh", { cookie: loginForLogout.cookie, origin: ctx.cfg.feOrigin });
    const noStore = /no-store/i.test(lo.cacheControl ?? "");
    const refreshRejected = !rf.network && !ok(ctx, "refresh", rf) && !rf.hasAccess;
    record("S9", ok(ctx, "logout", lo) && refreshRejected && noStore ? pass({ logout: ev(lo), refreshAfter: ev(rf) }) : fail(!ok(ctx, "logout", lo) ? "로그아웃 응답이 기대 상태가 아님" : !refreshRejected ? "로그아웃 후 refresh가 통과" : "Cache-Control no-store 없음", { logout: ev(lo), refreshAfter: ev(rf) }));
  }

  // 자동화하지 않는 단계: manual 입력(운영자 서약)만 반영한다. 서약은 source=manual로 표시한다.
  // 순서상 앞 단계가 FAIL이면(자동이든 manual이든) 뒤 manual 입력은 반영하지 않고 BLOCKED로 둔다.
  let earlierFail = null;
  for (const [id] of STEPS) {
    if (!results[id]) {
      const m = manual[id];
      if (earlierFail) results[id] = notRun(`BLOCKED: ${earlierFail} FAIL`);
      else if (m && (m.status === "PASS" || m.status === "FAIL") && typeof m.note === "string" && m.note) results[id] = { status: m.status, source: "manual", evidence: { note: m.note } };
      else results[id] = notRun(NOT_AUTOMATED_REASON[id] ?? "실행되지 않음");
    }
    if (results[id].status === "FAIL" && !earlierFail) earlierFail = id;
  }
  return finalize(results, ctx);
}
export function finalize(results, ctx) {
  const rows = STEPS.map(([id, title]) => ({ id, title, ...results[id] }));
  const allPass = rows.every((r) => r.status === "PASS");
  const loopback = Boolean(ctx.cfg.loopback);
  const verdict = allPass && !loopback ? "PASS" : "HOLD";
  const counts = { PASS_auto: 0, PASS_manual: 0, FAIL: 0, NOT_RUN: 0 };
  for (const r of rows) counts[r.status === "PASS" ? ((r.source ?? "").includes("manual") ? "PASS_manual" : "PASS_auto") : r.status] += 1;
  return {
    mode: "execute", counts, verdict,
    verdictReason: verdict === "PASS" ? (counts.PASS_manual > 0 ? `자동 ${counts.PASS_auto}건 + 운영자 서약 ${counts.PASS_manual}건(실행기가 검증하지 않은 값 포함)` : "필수 단계 전부 자동 PASS") : loopback ? "loopback(모의) 대상은 출시 판정에 쓸 수 없음" : "PASS가 아닌 필수 단계가 있음",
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
    else throw new Error(`알 수 없는 인자: ${argv[i]}`);
  }
  return a;
}

function promptLine(question) {
  return new Promise((resolve) => {
    // TTY면 입력을 화면에 되울리지 않는다(출력 스트림을 버리는 쪽으로 보낸다). TTY가 아니면(파이프) 되울림이 없다.
    const sink = new Writable({ write(_c, _e, cb) { cb(); } });
    const rl = createInterface({ input: process.stdin, output: sink, terminal: Boolean(process.stdin.isTTY) });
    process.stderr.write(question);
    rl.once("line", (l) => { rl.close(); resolve(l.trim()); });
    rl.once("close", () => resolve(undefined));
  });
}

/** 출력 직전 마스킹을 거쳐 JSON 한 덩어리로 낸다. */
export function render(obj, masker) { return masker.scrub(JSON.stringify(obj, null, 2)); }

export async function main(argv, env = process.env, io = { out: (s) => process.stdout.write(s + "\n"), err: (s) => process.stderr.write(s + "\n") }, fetchImpl = globalThis.fetch, extraDeps = {}) {
  const masker = new Masker();
  let args;
  try { args = parseArgs(argv); } catch (e) { io.err(e.message); return 1; }
  let raw = {};
  if (args.config) {
    try { raw = JSON.parse(readFileSync(args.config, "utf8")); } catch { io.err("설정 파일을 읽을 수 없다"); return 1; }
  }
  let cfgResult;
  try { cfgResult = validateConfig(raw); } catch (e) { io.err(e.message); return 1; }

  if (!args.execute) {
    io.out(render(buildPlan(cfgResult), masker));
    io.err("dry-run: 네트워크를 호출하지 않았다. 실제 실행은 --execute 가 필요하다.");
    return 1; // 실행하지 않았으므로 출시 판정 PASS가 아니다
  }
  if (!cfgResult.ok) { io.err(`설정 누락: ${cfgResult.missing.join(", ")}`); return 1; }

  let inputs = {};
  if (args.inputs) {
    try { inputs = JSON.parse(readFileSync(args.inputs, "utf8")); } catch { io.err("입력 파일을 읽을 수 없다"); return 1; }
  }
  const email = inputs.email ?? env.OBE_EMAIL;
  const password = inputs.password ?? env.OBE_PASSWORD;
  if (!email || !password) { io.err("테스트 계정 email/password가 필요하다(입력 파일 또는 OBE_EMAIL·OBE_PASSWORD). 실제 개인 이메일을 쓰지 않는다."); return 1; }
  masker.add(email); masker.add(password);
  const getHumanInput = async (kind) => {
    if (kind === "code" && typeof inputs.code === "string" && inputs.code) return inputs.code;
    return promptLine("이메일로 받은 인증 코드를 입력하세요(화면에 표시되지 않는다. 입력 파일 사용을 권장): ");
  };
  let result;
  try {
    result = await runE2E(cfgResult, { fetch: fetchImpl, masker, secrets: { email, password }, getHumanInput, attest: { sesRealPath: inputs.sesRealPathConfirmed === true }, manual: inputs.manual ?? {}, ...extraDeps });
  } catch { io.err("설정 오류 또는 실행 중 오류로 중단했다(상세 값은 출력하지 않는다)"); return 1; }
  io.out(render(result, masker));
  return result.verdict === "PASS" ? 0 : 1;
}

export function isEntrypoint(moduleUrl, argv1) {
  if (!argv1) return false;
  try { return moduleUrl === pathToFileURL(realpathSync(argv1)).href; } catch { return false; }
}

if (isEntrypoint(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, () => { process.stderr.write("설정 오류\n"); process.exitCode = 1; });
}
