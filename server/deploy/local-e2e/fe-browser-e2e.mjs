#!/usr/bin/env node
// L-FE: 실제 브라우저(Chromium) 시나리오 (RPL-547 LOCAL E2E). page.route 같은 응답 가로채기·모의를 쓰지 않는다.
// 브라우저는 호스트 이름을 127.0.0.1(게이트웨이)로 매핑하고(--host-resolver-rules), 이 컨텍스트에만 자체 서명 인증서 오류를 무시한다.
// 이 방식은 DEV의 실제 도메인·TLS·CORS 설정 검증을 대신하지 않는다(DEV E2E 항목).
// 흐름: (1) FE 첫 화면 (2) 브라우저에서 OAuth /authorize 시작 -> FE /login 도착 (3) 계정 준비(브라우저 fetch로 가입·인증, 실제 CORS 경로)
//       (4) 로그인 화면에서 실제 제출 -> 쿠키·이동 관측 (5) 브라우저 refresh·로그아웃(credentials: include)
// 토큰·쿠키 값·코드는 출력하지 않는다. 사용: LOCAL_E2E_RUN_DIR=<run> node fe-browser-e2e.mjs
import { createRequire } from "node:module";
import http from "node:http";
import { randomBytes } from "node:crypto";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const APP = "https://devai.ranikunlabs.com";
const API = "https://api.devai.ranikunlabs.com";
const OAUTH = "https://oauth.devai.ranikunlabs.com";
const SHIM_PORT = Number(process.env.IDENTITY_SHIM_PORT ?? 18081);
const CLIENT_ID = process.env.LOCAL_TEST_CLIENT_ID ?? "local-e2e-test-client";
const SHOT = process.env.SHOT_DIR; // 선택: 화면 캡처 저장 위치(커밋하지 않는다)

let failed = false;
const out = [];
const check = (id, title, ok, observed) => { out.push(ok); if (!ok) failed = true; console.log(`${ok ? "PASS" : "FAIL"} ${id} ${title} | ${observed}`); };
const peek = (email) => new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: SHIM_PORT, path: `/__local-e2e/mailbox?email=${encodeURIComponent(email)}` }, (res) => {
  const c = []; res.on("data", (d) => c.push(d)); res.on("end", () => resolve(res.statusCode === 200 ? JSON.parse(Buffer.concat(c).toString()).code : null));
}).on("error", reject));

const rules = "MAP devai.ranikunlabs.com 127.0.0.1, MAP api.devai.ranikunlabs.com 127.0.0.1, MAP oauth.devai.ranikunlabs.com 127.0.0.1, MAP mcp.devai.ranikunlabs.com 127.0.0.1";
const browser = await chromium.launch({ env: { ...process.env, HTTPS_PROXY: "", https_proxy: "", HTTP_PROXY: "", http_proxy: "", ALL_PROXY: "", all_proxy: "" }, args: [`--host-resolver-rules=${rules}`, "--no-proxy-server"] });
const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "ko-KR" });
const page = await context.newPage();
const consoleErrors = [];
const apiCalls = [];
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text().slice(0, 160)); });
page.on("response", (r) => { const u = new URL(r.url()); if (u.host === "api.devai.ranikunlabs.com") apiCalls.push(`${r.request().method()} ${u.pathname} ${r.status()}`); });

try {
  // (1) FE 첫 화면
  const home = await page.goto(`${APP}/`, { waitUntil: "load" });
  check("B1", "FE 첫 화면 로드(실제 FE 개발 서버, 게이트웨이 경유 HTTPS)", home?.status() === 200 && (await page.locator("body").innerText()).length > 20, `status=${home?.status()} title=${await page.title()}`);

  // (2) 브라우저에서 OAuth authorize 시작 -> FE /login으로 도착
  const authorize = `${OAUTH}/authorize?client_id=${CLIENT_ID}&response_type=code&redirect_uri=${encodeURIComponent("https://claude.ai/api/mcp/auth_callback")}&scope=mcp%3Aread&resource=${encodeURIComponent("https://mcp.devai.ranikunlabs.com/mcp")}&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&state=local-e2e`;
  await page.goto(authorize, { waitUntil: "load" });
  const landed = new URL(page.url());
  const keys = [...landed.searchParams.keys()].sort().join(",");
  check("B2", "브라우저 OAuth 시작이 FE /login 으로 도착(쿼리 키만 기록)", landed.origin === APP && landed.pathname === "/login", `url=${landed.origin}${landed.pathname} queryKeys=${keys}`);
  const cookiesAfterStart = await context.cookies();
  const bind = cookiesAfterStart.find((c) => c.name === "__Host-devai_bind");
  check("B2b", "바인딩 쿠키가 브라우저에 저장됨(__Host- 접두 규칙 통과)", !!bind && bind.secure && bind.httpOnly && bind.path === "/", `present=${!!bind} secure=${bind?.secure} httpOnly=${bind?.httpOnly} sameSite=${bind?.sameSite} path=${bind?.path}`);
  const invalidAlert = await page.getByText("연결 요청 정보가 올바르지 않아요").count();
  check("B2c", "FE가 OAuth 진입 쿼리를 받아들임(알림 '연결 요청 정보가 올바르지 않아요' 없음)", invalidAlert === 0, `invalidAlertCount=${invalidAlert}`);
  if (SHOT) await page.screenshot({ path: `${SHOT}/b2-login.png` });
  const loginUrl = page.url();

  // (3) 계정 준비: 브라우저 fetch (FE origin -> API origin, 실제 CORS·쿠키 경로)
  const suffix = randomBytes(4).toString("hex");
  const loginId = `br-${suffix}`; const email = `br-${suffix}@example.test`; const password = `Pw-${randomBytes(9).toString("base64url")}!`;
  const post = (p, body) => page.evaluate(async ({ url, body }) => {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, credentials: "include", body: JSON.stringify(body) });
      return { status: r.status, json: await r.json().catch(() => null) };
    } catch (e) { return { status: 0, error: String(e).slice(0, 120) }; }
  }, { url: `${API}${p}`, body });
  let r = await post("/api/v1/auth/dev-ai/signup", { loginId, email, password });
  check("B3a", "브라우저 fetch 가입(CORS 통과 여부 포함)", r.status === 201, `status=${r.status} err=${r.error ?? r.json?.error ?? r.json?.status}`);
  if (r.status === 201) {
    await post("/api/v1/auth/dev-ai/email-verification/request", { loginId });
    const code = await peek(email);
    r = await post("/api/v1/auth/dev-ai/email-verification/confirm", { loginId, code });
    check("B3b", "브라우저 fetch 이메일 인증", r.status === 200, `status=${r.status}`);

    // (4) 로그인 화면에서 실제 제출
    // OAuth 진입 쿼리가 FE에서 거부되는 동안(B2c)에도 로그인 화면 자체는 따로 확인하려고 쿼리 없는 /login에서 제출한다.
    const entryOk = invalidAlert === 0;
    await page.goto(entryOk ? loginUrl : `${APP}/login`, { waitUntil: "load" });
    await page.locator("#login-user-id").fill(loginId);
    await page.locator('input[type="password"]').first().fill(password);
    await Promise.all([
      page.waitForResponse((resp) => resp.url().includes("/session/login"), { timeout: 15000 }).catch(() => null),
      page.getByRole("button", { name: "로그인", exact: true }).click(),
    ]);
    await page.waitForTimeout(1500);
    const after = new URL(page.url());
    const rc = (await context.cookies()).find((c) => c.name === "__Secure-devai_refresh");
    check("B4a", "로그인 제출: 브라우저에 refresh 쿠키 저장(HttpOnly·Secure)", !!rc && rc.httpOnly && rc.secure, `present=${!!rc} httpOnly=${rc?.httpOnly} secure=${rc?.secure} sameSite=${rc?.sameSite} path=${rc?.path}`);
    if (entryOk) check("B4b", "로그인 성공 뒤 동의 화면(/oauth/consent)으로 이동", after.pathname === "/oauth/consent", `path=${after.pathname}`);
    else console.log("NOT_RUN B4b 로그인 성공 뒤 동의 화면 이동: B2c 실패(FE가 OAuth 진입 쿼리를 거부)로 진입값 없이 로그인만 확인했다");
    if (SHOT) await page.screenshot({ path: `${SHOT}/b4-after-login.png` });
    const bodyText = (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 160);
    console.log(`INFO consent screen text(160): ${bodyText}`);

    // (5) refresh -> logout (브라우저 쿠키 사용)
    r = await post("/api/v1/auth/dev-ai/session/refresh", {});
    check("B5a", "브라우저 refresh(쿠키 자동 전송, credentials:include)", r.status === 200, `status=${r.status} err=${r.error ?? r.json?.error}`);
    r = await post("/api/v1/auth/dev-ai/session/logout", {});
    const rcAfter = (await context.cookies()).find((c) => c.name === "__Secure-devai_refresh");
    check("B5b", "브라우저 로그아웃: 쿠키 삭제", r.status === 200 && !rcAfter, `status=${r.status} cookieRemaining=${!!rcAfter}`);
    r = await post("/api/v1/auth/dev-ai/session/refresh", {});
    check("B5c", "로그아웃 뒤 브라우저 refresh 거부", r.status === 401, `status=${r.status}`);
  }
} finally {
  console.log(`INFO api calls seen by browser: ${apiCalls.join(" | ")}`);
  console.log(`INFO console errors(${consoleErrors.length}): ${consoleErrors.slice(0, 5).join(" || ")}`);
  await browser.close();
}
console.log(`SUMMARY pass=${out.filter(Boolean).length} fail=${out.filter((x) => !x).length}`);
process.exit(failed ? 1 : 0);
