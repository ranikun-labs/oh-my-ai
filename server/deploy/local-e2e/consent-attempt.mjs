#!/usr/bin/env node
// [폐기: 4차 이후 browser-full-e2e.mjs가 대체한다. 이 파일은 claude.ai 접속 차단이 없어 쓰지 않는다.]
// L-CONSENT: OAuth 동의 단계를 한 번만 시도해 어디서 막히는지 기록한다 (RPL-547 LOCAL E2E). 진단을 반복하지 않는다.
// 흐름: 브라우저 OAuth 시작 -> 로그인(UI) -> 동의 화면 -> 허용 버튼 클릭 -> 브라우저가 본 API·OAuth 요청과 상태, 최종 URL을 기록한다.
// 토큰·쿠키 값·코드는 출력하지 않는다. 사용: LOCAL_E2E_RUN_DIR=<run> node consent-attempt.mjs
import { createRequire } from "node:module";
import http from "node:http";
import { randomBytes } from "node:crypto";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const APP = "https://devai.ranikunlabs.com", API = "https://api.devai.ranikunlabs.com", OAUTH = "https://oauth.devai.ranikunlabs.com";
const peek = (email) => new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: 18081, path: `/__local-e2e/mailbox?email=${encodeURIComponent(email)}` }, (res) => {
  const c = []; res.on("data", (d) => c.push(d)); res.on("end", () => resolve(res.statusCode === 200 ? JSON.parse(Buffer.concat(c).toString()).code : null));
}).on("error", reject));
const rules = ["devai", "api.devai", "oauth.devai", "mcp.devai"].map((h) => `MAP ${h}.ranikunlabs.com 127.0.0.1`).join(", ");
const browser = await chromium.launch({ env: { ...process.env, HTTPS_PROXY: "", https_proxy: "", HTTP_PROXY: "", http_proxy: "" }, args: [`--host-resolver-rules=${rules}`] });
const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "ko-KR" });
const page = await context.newPage();
const seen = [];
page.on("response", (r) => { const u = new URL(r.url()); if (/^(api|oauth|mcp)\.devai/.test(u.host)) seen.push(`${r.request().method()} ${u.host.split(".")[0]}${u.pathname} ${r.status()}`); });
const s = randomBytes(4).toString("hex");
const u = { loginId: `co-${s}`, email: `co-${s}@example.test`, password: `Pw-${randomBytes(9).toString("base64url")}!` };
try {
  await page.goto(`${APP}/`);
  const post = (p, body) => page.evaluate(async ({ url, body }) => { const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, credentials: "include", body: JSON.stringify(body) }); return r.status; }, { url: `${API}/api/v1/auth/dev-ai${p}`, body });
  await post("/signup", u); await post("/email-verification/request", { loginId: u.loginId });
  await post("/email-verification/confirm", { loginId: u.loginId, code: await peek(u.email) });
  await page.goto(`${OAUTH}/authorize?client_id=local-e2e-test-client&response_type=code&redirect_uri=${encodeURIComponent("https://claude.ai/api/mcp/auth_callback")}&scope=mcp%3Aread&resource=${encodeURIComponent("https://mcp.devai.ranikunlabs.com/mcp")}&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&state=local-e2e`);
  await page.locator("#login-user-id").fill(u.loginId);
  await page.locator('input[type="password"]').first().fill(u.password);
  await page.getByRole("button", { name: "로그인", exact: true }).click();
  await page.waitForURL(/\/oauth\/consent/, { timeout: 15000 });
  console.log(`INFO 동의 화면 도착: ${new URL(page.url()).pathname}`);
  const buttons = await page.getByRole("button").allInnerTexts();
  console.log(`INFO 동의 화면 버튼: ${buttons.map((b) => b.replace(/\s+/g, " ").slice(0, 20)).join(" | ")}`);
  const allow = page.getByRole("button", { name: /허용|동의|연결/ }).first();
  if ((await allow.count()) === 0) console.log("RESULT BLOCKED 동의 화면에 허용 버튼이 없다");
  else {
    await allow.click();
    await page.waitForTimeout(4000);
    const finalUrl = new URL(page.url());
    console.log(`INFO 클릭 뒤 최종 위치: ${finalUrl.host}${finalUrl.pathname}`);
    console.log(`INFO 화면 문구(120): ${(await page.locator("body").innerText()).replace(/\s+/g, " ").slice(-120)}`);
  }
} catch (e) {
  console.log(`RESULT BLOCKED 예외: ${String(e).split("\n")[0].slice(0, 160)}`);
} finally {
  console.log(`INFO 브라우저가 본 요청: ${seen.join(" | ")}`);
  await browser.close();
}
