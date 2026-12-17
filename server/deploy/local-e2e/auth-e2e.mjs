#!/usr/bin/env node
// L-AUTH: 인증 HTTP API 실제 호출 시나리오 (RPL-547 LOCAL E2E). 가짜 응답 없음.
// 경로: 이 스크립트 -> 로컬 HTTPS 게이트웨이(api.devai.ranikunlabs.com) -> API Gateway 대역 -> 실제 StreamLambdaHandler
//       -> 실제 DynamoDB Local. 이메일 코드는 시험 전용 발송 어댑터(sender=dev)의 우편함을 shim 포트의 진단 경로로 꺼낸다.
// 토큰·쿠키·코드·비밀번호는 출력하지 않는다(상태 코드·오류 코드·속성 이름만). 하나라도 실패하면 exit 1.
// 환경: LOCAL_E2E_RUN_DIR(게이트웨이 인증서 위치), GATEWAY_PORT(기본 443), IDENTITY_SHIM_PORT(기본 18081), LOCAL_FE_ORIGIN
import https from "node:https";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

const RUN = process.env.LOCAL_E2E_RUN_DIR ?? "";
const CA = fs.readFileSync(path.join(RUN, "gateway-cert.pem"));
const GW_PORT = Number(process.env.GATEWAY_PORT ?? 443);
const SHIM_PORT = Number(process.env.IDENTITY_SHIM_PORT ?? 18081);
const API_HOST = "api.devai.ranikunlabs.com";
const FE_ORIGIN = process.env.LOCAL_FE_ORIGIN ?? "https://devai.ranikunlabs.com";
const BASE = "/api/v1/auth/dev-ai";

function call(method, urlPath, { body, headers = {}, cookie, origin = FE_ORIGIN } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const h = { host: API_HOST, ...headers };
    if (payload !== undefined) { h["content-type"] = "application/json"; h["content-length"] = Buffer.byteLength(payload); }
    if (origin) h.origin = origin;
    if (cookie) h.cookie = cookie;
    const req = https.request({ host: "127.0.0.1", port: GW_PORT, servername: API_HOST, ca: CA, method, path: urlPath, headers: h }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json; try { json = JSON.parse(text); } catch { json = undefined; }
        const setCookie = [].concat(res.headers["set-cookie"] ?? []);
        resolve({ status: res.statusCode, json, setCookie, headers: res.headers });
      });
    });
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function peekCode(email) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: SHIM_PORT, path: `/__local-e2e/mailbox?email=${encodeURIComponent(email)}` }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { try { resolve(res.statusCode === 200 ? JSON.parse(Buffer.concat(chunks).toString()).code : null); } catch (e) { reject(e); } });
    }).on("error", reject);
  });
}

const refreshPair = (setCookie) => {
  const line = setCookie.find((c) => c.startsWith("__Secure-devai_refresh="));
  return line ? { pair: line.split(";")[0], attrs: line.split(";").slice(1).map((a) => a.trim().split("=")[0].toLowerCase()), raw: line } : null;
};

const results = [];
let failed = false;
function check(id, title, ok, observed) {
  results.push({ id, title, ok });
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${title} | ${observed}`);
}

const suffix = randomBytes(4).toString("hex");
const loginId = `e2e-${suffix}`;
const email = `e2e-${suffix}@example.test`;
const password = `Pw-${randomBytes(9).toString("base64url")}!`;
const only = new Set((process.env.ONLY ?? "").split(",").filter(Boolean));

// 1) 가입
let r = await call("POST", `${BASE}/signup`, { body: { loginId, email, password } });
check("A1", "가입 요청", r.status === 201 && r.json?.status === "verification_required", `status=${r.status} body.status=${r.json?.status ?? r.json?.error}`);

// F1 중복 가입: 인증 API 998210e부터 신규·이메일 중복·로그인 ID 중복이 모두 201 {"status":"verification_required"}이고 409는 없다(계정 존재 비노출).
// 중복 쪽은 계정이 만들어지지 않아야 하고(그 자격으로 로그인 불가) DEV 우편함 noticeCount가 1 늘어야 한다.
const newBody = r.json;
const peekCounts = (em) => new Promise((resolve, reject) => {
  http.get({ host: "127.0.0.1", port: SHIM_PORT, path: `/__local-e2e/mailbox-counts?email=${encodeURIComponent(em)}` }, (res) => {
    const chunks = []; res.on("data", (c) => chunks.push(c));
    res.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch (e) { reject(e); } });
  }).on("error", reject);
});
const nc0 = await peekCounts(email);
r = await call("POST", `${BASE}/signup`, { body: { loginId, email, password } });
check("F1", "같은 이메일·같은 로그인 ID 중복 가입 응답이 새 가입 응답과 같음(409 없음)", r.status === 201 && JSON.stringify(r.json) === JSON.stringify(newBody), `status=${r.status} body.status=${r.json?.status ?? r.json?.error}`);
// F1b 같은 email 다른 loginId, 같은 loginId 다른 email
const otherLogin = `x-${suffix}`, otherPw = `Pw-${randomBytes(9).toString("base64url")}!`, otherEmail = `other-${suffix}@example.test`;
r = await call("POST", `${BASE}/signup`, { body: { loginId: otherLogin, email, password: otherPw } });
const s1 = r.status, same1 = JSON.stringify(r.json) === JSON.stringify(newBody);
const nc1 = await peekCounts(email);
const nd0 = await peekCounts(otherEmail);
r = await call("POST", `${BASE}/signup`, { body: { loginId, email: otherEmail, password: otherPw } });
const nd1 = await peekCounts(otherEmail);
check("F1b", "같은 이메일·같은 로그인 ID 각각 새 가입과 같은 응답(201 verification_required)", s1 === 201 && same1 && r.status === 201 && JSON.stringify(r.json) === JSON.stringify(newBody), `sameEmail=${s1} sameLoginId=${r.status}`);
check("F1c", "중복마다 DEV 우편함 noticeCount가 1 늘어남(안내 메일)", nc1.notice === nc0.notice + 2 && nd1.notice === nd0.notice + 1, `이메일 중복 쪽 notice ${nc0.notice}->${nc1.notice}(2건 제출: 같은 이메일 2회) 로그인 ID 중복 쪽 notice ${nd0.notice}->${nd1.notice}`);
r = await call("POST", `${BASE}/session/login`, { body: { loginId: otherLogin, password: otherPw } });
const dupLogin = r.status;
r = await call("POST", `${BASE}/session/login`, { body: { loginId, password: otherPw } });
check("F1d", "중복 가입이 만든 계정은 없음: 중복 쪽 자격으로 로그인 불가", [401, 403].includes(dupLogin) && [401, 403].includes(r.status), `다른 로그인 ID 로그인=${dupLogin} 같은 로그인 ID+새 비밀번호 로그인=${r.status}`);

// 2) 인증 전 로그인 거부
r = await call("POST", `${BASE}/session/login`, { body: { loginId, password } });
check("A2", "인증 전 로그인 거부", r.status !== 200 && !refreshPair(r.setCookie), `status=${r.status} error=${r.json?.error}`);

// 3) 인증 코드 요청 -> 우편함 -> 오답 -> 정답
r = await call("POST", `${BASE}/email-verification/request`, { body: { loginId } });
check("A3a", "인증 코드 발송 요청", r.status === 202, `status=${r.status}`);
const code = await peekCode(email);
check("A3b", "시험 전용 우편함에서 코드 확인", typeof code === "string" && code.length >= 4, `code present=${code !== null}`);
r = await call("POST", `${BASE}/email-verification/confirm`, { body: { loginId, code: code === "000000" ? "111111" : "000000" } });
check("F5", "틀린 코드 거부", r.status === 400 && r.json?.error === "INVALID_REQUEST", `status=${r.status} error=${r.json?.error}`);
r = await call("POST", `${BASE}/email-verification/confirm`, { body: { loginId, code } });
check("A4", "올바른 코드로 인증 완료", r.status === 200 && r.json?.status === "verified", `status=${r.status} body.status=${r.json?.status ?? r.json?.error}`);

// F3 / F2
r = await call("POST", `${BASE}/session/login`, { body: { loginId, password: `${password}x` } });
check("F3", "틀린 비밀번호 거부", r.status === 401, `status=${r.status} error=${r.json?.error}`);
r = await call("POST", `${BASE}/session/login`, { body: { loginId, password }, origin: "https://evil.example" });
check("F2", "승인되지 않은 Origin 거부(403, 쿠키 없음, CORS 허용 헤더 없음)", r.status === 403 && !refreshPair(r.setCookie) && !r.headers["access-control-allow-origin"],
  `status=${r.status} error=${r.json?.error ?? "(JSON 본문 없음: 인증 API의 CORS 필터가 먼저 거부, 본문은 평문)"} ACAO=${r.headers["access-control-allow-origin"] ?? "none"}`);
r = await call("POST", `${BASE}/session/login`, { body: { loginId, password }, origin: null });
check("F2b", "Origin 없는 로그인 거부", r.status === 403, `status=${r.status}`);

// 4) 로그인
r = await call("POST", `${BASE}/session/login`, { body: { loginId, password } });
const c1 = refreshPair(r.setCookie);
const access = r.json?.accessToken;
const attrs = c1?.attrs ?? [];
check("A5", "로그인: Access 발급 + refresh 쿠키", r.status === 200 && typeof access === "string" && !!c1,
  `status=${r.status} access present=${typeof access === "string"} cookie present=${!!c1}`);
check("A5b", "refresh 쿠키 속성(HttpOnly·Secure·Path·SameSite·Max-Age, __Secure- 접두)", ["httponly", "secure", "path", "samesite", "max-age"].every((a) => attrs.includes(a)) && c1.raw.startsWith("__Secure-"),
  `attrs=${attrs.join(",")} samesite=${(c1?.raw.match(/samesite=(\w+)/i) ?? [])[1]}`);
if (typeof access === "string") {
  const [h, p] = access.split(".");
  const claims = JSON.parse(Buffer.from(p, "base64url").toString());
  const header = JSON.parse(Buffer.from(h, "base64url").toString());
  const life = claims.exp - claims.iat;
  check("A5c", "Access JWT 형식(iss·aud·수명, 값 해석만)", claims.iss === "urn:ranikunlabs:identity:devai" && claims.aud === "devai-identity-api",
    `alg=${header.alg} iss/aud match=${claims.iss === "urn:ranikunlabs:identity:devai" && claims.aud === "devai-identity-api"} lifetimeSeconds=${life} claimKeys=${Object.keys(claims).sort().join(",")}`);
}

// 5) refresh 정상 회전
r = await call("POST", `${BASE}/session/refresh`, { body: {}, cookie: c1?.pair });
const c2 = refreshPair(r.setCookie);
check("A6", "refresh 회전: 새 Access + 새 쿠키", r.status === 200 && !!c2 && c2.pair !== c1?.pair, `status=${r.status} rotated=${!!c2 && c2.pair !== c1?.pair}`);

// F6 refresh 재사용(이미 회전된 옛 쿠키) -> 거부, 이어서 가족 전체 폐기 확인
r = await call("POST", `${BASE}/session/refresh`, { body: {}, cookie: c1?.pair });
check("F6", "회전된 옛 refresh 재사용 거부", r.status === 401 && r.json?.error === "invalid_grant", `status=${r.status} error=${r.json?.error}`);
r = await call("POST", `${BASE}/session/refresh`, { body: {}, cookie: c2?.pair });
check("F6b", "재사용 감지 뒤 같은 가족의 최신 쿠키도 무효(가족 폐기)", r.status === 401, `status=${r.status} error=${r.json?.error} (계약 확인 필요: 폐기 기대)`);

// 6) 새 세션 -> 로그아웃 -> 로그아웃 뒤 refresh 거부
r = await call("POST", `${BASE}/session/login`, { body: { loginId, password } });
const c3 = refreshPair(r.setCookie);
r = await call("POST", `${BASE}/session/logout`, { body: {}, cookie: c3?.pair });
const cleared = refreshPair(r.setCookie);
check("A7", "로그아웃: refresh 세션 닫힘 + 쿠키 삭제", r.status === 200 && r.json?.status === "refresh_session_closed" && /max-age=0/i.test(cleared?.raw ?? ""), `status=${r.status} status=${r.json?.status} deleteCookie=${/max-age=0/i.test(cleared?.raw ?? "")}`);
r = await call("POST", `${BASE}/session/refresh`, { body: {}, cookie: c3?.pair });
check("A8", "로그아웃 뒤 refresh 거부", r.status === 401, `status=${r.status} error=${r.json?.error}`);

// F4 회수(로그아웃)와 refresh 경쟁 + 동시 refresh: 같은 쿠키로 동시에 N번 -> 성공은 최대 1번
r = await call("POST", `${BASE}/session/login`, { body: { loginId, password } });
const c4 = refreshPair(r.setCookie);
const burst = await Promise.all(Array.from({ length: 8 }, () => call("POST", `${BASE}/session/refresh`, { body: {}, cookie: c4?.pair })));
const ok200 = burst.filter((x) => x.status === 200).length;
check("F4a", "같은 refresh 쿠키 동시 8회: 성공은 최대 1회", ok200 <= 1, `200 count=${ok200} statuses=${burst.map((x) => x.status).sort().join(",")}`);
r = await call("POST", `${BASE}/session/login`, { body: { loginId, password } });
const c5 = refreshPair(r.setCookie);
const race = await Promise.all([
  call("POST", `${BASE}/session/logout`, { body: {}, cookie: c5?.pair }),
  call("POST", `${BASE}/session/refresh`, { body: {}, cookie: c5?.pair }),
]);
const after = await call("POST", `${BASE}/session/refresh`, { body: {}, cookie: refreshPair(race[1].setCookie)?.pair ?? c5?.pair });
check("F4b", "로그아웃과 refresh가 경쟁해도 끝난 뒤 어떤 쿠키로도 세션이 열려 있지 않다", after.status !== 200,
  `logout=${race[0].status} refresh=${race[1].status} afterAnyCookie=${after.status}`);

console.log(`SUMMARY pass=${results.filter((x) => x.ok).length} fail=${results.filter((x) => !x.ok).length}`);
process.exit(failed ? 1 : 0);
