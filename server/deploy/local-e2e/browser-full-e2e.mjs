#!/usr/bin/env node
// L-BROWSER-FULL: 브라우저 수준 정상 흐름 전체 + 실패 시나리오 (RPL-547 4차). 실제 Chromium, 실제 HTTP, 실제 DynamoDB Local.
// 응답 가로채기·모의 없음. 예외: claude.ai(실제 외부 클라이언트) 도착 요청은 외부로 보내지 않고 abort하며 URL만 읽는다(DEV E2E 항목).
// 가입·인증 코드 제출은 브라우저 fetch(FE 출처, 실제 CORS 경로)로 한다. 로그인·동의는 FE 화면을 실제로 조작한다.
// 토큰·코드·쿠키·동의토큰 값은 출력하지 않는다. 사용: LOCAL_E2E_RUN_DIR=<run> node browser-full-e2e.mjs
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as F from "./lib-flow.mjs";
import { runLock, runLoginLock } from "./lock-block.mjs";
import { runExtra } from "./extra-scenarios.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const APP = F.FE_ORIGIN, API = `https://${F.HOST.api}`, OAUTH = `https://${F.HOST.oauth}`;
const SERVER_DIR = process.env.OMA_SERVER_DIR;
if (!SERVER_DIR) { console.error("OMA_SERVER_DIR(oh-my-ai/server 경로)이 필요하다"); process.exit(2); }
const RECONSENT_CONFIGURED = typeof process.env.LOCAL_RECONSENT_URL === "string" && process.env.LOCAL_RECONSENT_URL !== "";
if (RECONSENT_CONFIGURED) { // 재동의 URL은 https이고 하네스가 로컬로 해석하는 호스트여야 한다(외부로 나가지 않게)
  let ru; try { ru = new URL(process.env.LOCAL_RECONSENT_URL); } catch { ru = null; }
  const LOCAL_HOSTS = ["devai", "api.devai", "oauth.devai", "mcp.devai"].map((h) => `${h}.ranikunlabs.com`);
  if (!ru || ru.protocol !== "https:" || !LOCAL_HOSTS.includes(ru.hostname)) { console.error("LOCAL_RECONSENT_URL은 https이고 하네스 로컬 해석 호스트여야 한다: " + LOCAL_HOSTS.join(", ")); process.exit(2); }
}
const serverRequire = createRequire(`${SERVER_DIR}/package.json`);
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const logLines = [];
/** run-identity.sh가 RUN_DIR에 남긴 기동 방식(lambda|bypass). RESULTS에 어느 쪽으로 실행했는지 적기 위해 RUN-LOG 머리말에 옮긴다. */
const identityMode = () => { try { return fs.readFileSync(path.join(process.env.LOCAL_E2E_RUN_DIR ?? "", "identity-mode"), "utf8").trim() || "(기록 없음)"; } catch { return "(기록 없음)"; } };
/** 비밀값을 지운 URL(code, nonce, 토큰류 쿼리 값은 가린다). */
const safeUrl = (raw) => { try { const u = new URL(raw); for (const k of ["code", "nonce", "token", "access_token", "refresh_token"]) if (u.searchParams.has(k)) u.searchParams.set(k, "<가림>"); return u.toString(); } catch { return String(raw).slice(0, 120); } };
const { DynamoDBClient, ScanCommand, UpdateItemCommand } = serverRequire("@aws-sdk/client-dynamodb");
const ddb = new DynamoDBClient({ endpoint: "http://127.0.0.1:18000", region: "us-east-1", credentials: { accessKeyId: "x", secretAccessKey: "x" } });
const TABLE = "local-platform-oauth-state";

const rows = [];
/** 이 하네스 브랜치의 HEAD(RUN-LOG 머리말용). git이 없거나 실패하면 UNKNOWN. */
/** 작업 트리가 깨끗한가(git status --porcelain 비어 있음). 확인할 수 없으면 UNKNOWN. 하네스 디렉터리 기준이다. */
function harnessDirty() { try { return execFileSync("git", ["-C", path.dirname(new URL(import.meta.url).pathname), "status", "--porcelain", "--", "."], { encoding: "utf8" }).trim() === "" ? "깨끗함" : "수정됨(dirty)"; } catch { return "UNKNOWN"; } }
function harnessHead() { try { return execFileSync("git", ["-C", path.dirname(new URL(import.meta.url).pathname), "rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch { return "UNKNOWN"; } }
const STATUSES = new Set(["PASS", "FAIL", "INFO", "BLOCKED", "UNKNOWN", "NOT_RUN"]);
// 거짓 PASS 방지: 알 수 없는 판정 값은 거부하고, PASS인데 노트가 "확인 불가"를 말하면 UNKNOWN으로 낮춘다. 집계의 PASS는 명시적 PASS 행만 센다(INFO·UNKNOWN·BLOCKED·NOT_RUN은 따로 센다).
const rec = (id, status, note) => { if (!STATUSES.has(status)) throw new Error(`알 수 없는 판정 값: ${status}`); if (status === "PASS" && /확인 불가/.test(note ?? "")) { note = `(PASS에서 UNKNOWN으로 낮춤: 노트가 확인 불가를 말함) ${note}`; status = "UNKNOWN"; } rows.push({ id, status }); const line = `${status.padEnd(8)} ${id} | ${note ?? ""}`; logLines.push(line); console.log(line); };
const ok = (id, cond, note) => rec(id, cond ? "PASS" : "FAIL", note);
// 증거(응답 본문·카운터 등)를 얻지 못했으면 PASS·FAIL 대신 BLOCKED로 기록한다("확인 불가").
const okIf = (evidence, id, cond, note) => evidence ? ok(id, cond, note) : rec(id, "BLOCKED", `확인 불가: 판정에 필요한 증거(응답 본문 또는 우편함 카운터)를 얻지 못했다. ${note ?? ""}`);

const rules = ["devai", "api.devai", "oauth.devai", "mcp.devai"].map((h) => `MAP ${h}.ranikunlabs.com 127.0.0.1`).join(", ") + ", MAP claude.ai ~NOTFOUND, MAP *.claude.ai ~NOTFOUND"; // 실제 claude.ai 접속 차단(이름 해석 실패)
const browser = await chromium.launch({ env: { ...process.env, HTTPS_PROXY: "", https_proxy: "", HTTP_PROXY: "", http_proxy: "", ALL_PROXY: "", all_proxy: "" }, args: [`--host-resolver-rules=${rules}`, "--no-proxy-server"] });
const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "ko-KR" });
const page = await context.newPage();
let captured = null; let trace = [];
await page.route(/^https:\/\/claude\.ai\//, (route) => route.abort());

const claudeSeen = []; let claudeResponses = 0;
let reqLog = [];
const cap = (url) => {
  const u = new URL(url);
  if (u.origin === "https://claude.ai") { if (!claudeSeen.includes(`${u.pathname}`)) claudeSeen.push(u.pathname); if (!captured) captured = url; }
  // 재동의 URL(로컬 FE 호스트)로 이동하면 그것도 종착으로 본다.
  else if (RECONSENT_CONFIGURED && url.startsWith(process.env.LOCAL_RECONSENT_URL) && !captured) captured = url;
};
page.on("request", (r) => { const u = new URL(r.url()); if (/^(oauth\.devai|api\.devai)/.test(u.host) || u.origin === "https://claude.ai" || (RECONSENT_CONFIGURED && r.url().startsWith(process.env.LOCAL_RECONSENT_URL))) reqLog.push({ m: r.method(), url: safeUrl(r.url()), nav: r.isNavigationRequest() }); });
page.on("requestfailed", (r) => cap(r.url()));
page.on("requestfailed", (r) => { const u = new URL(r.url()); trace.push(`FAILED ${u.host}${u.pathname} ${r.failure()?.errorText ?? ""}`); });
page.on("request", (r) => cap(r.url()));
page.on("request", (r) => { try { if (new URL(r.url()).pathname === "/oauth/login/callback") callbackUrls.push(r.url()); } catch { /* 무시 */ } }); // 콜백 재생 시험용(값은 출력하지 않는다)
page.on("response", (r) => { if (new URL(r.url()).origin === "https://claude.ai") claudeResponses++; });
page.on("response", (r) => { const loc = r.headers()["location"]; if (loc && loc.startsWith("https://claude.ai/")) cap(loc); const u = new URL(r.url()); if (/^(api|oauth|mcp)\.devai/.test(u.host)) trace.push(`${r.request().method()} ${u.host.split(".")[0]}${u.pathname} ${r.status()}`); });

const peek = async (email) => { const r = await F.shim(`/__local-e2e/mailbox?email=${encodeURIComponent(email)}`); try { return JSON.parse(r.text).code ?? null; } catch { return null; } };
// 직전 탐색(차단된 claude.ai 등)의 중단 이벤트와 겹치면 이동이 실패할 수 있어 최대 3번 다시 시도한다(하네스 안정화).
async function gotoApp() { for (let i = 0; i < 3; i++) { try { await page.goto("about:blank").catch(() => {}); await page.waitForTimeout(800); await page.goto(`${APP}/`, { waitUntil: "load" }); return; } catch (e) { if (i === 2) throw e; await page.waitForTimeout(1000); } } }
const post = async (p, body, withText = false) => { if (new URL(page.url()).origin !== APP) await gotoApp(); return post0(p, body, withText); };
// withText는 가입 응답처럼 비밀이 없는 본문만 읽을 때 쓴다(세션 응답 본문에는 Access 토큰이 있어 읽지 않는다).
const post0 = (p, body, withText = false) => page.evaluate(async ({ url, body, withText }) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, credentials: "include", body: JSON.stringify(body) });
  return withText ? { status: r.status, text: (await r.text()).slice(0, 200) } : { status: r.status };
}, { url: `${API}/api/v1/auth/dev-ai${p}`, body, withText });
const counts = async (email) => { const r = await F.shim(`/__local-e2e/mailbox-counts?email=${encodeURIComponent(email)}`); try { const j = JSON.parse(r.text); return { sent: j.sent, notice: j.notice }; } catch { return { sent: -1, notice: -1 }; } };

/** 브라우저로 /authorize를 시작해 FE 화면(로그인, 동의)을 필요한 만큼 조작하고, claude.ai 도착 요청의 쿼리를 돌려준다. */
let consentMentions = []; let endNote = ""; let endButtons = []; const callbackUrls = [];
async function authorizeInBrowser(user, { scope = "mcp:read", state = "s", pk = F.pkce(), resource = F.RESOURCE, reconsent = true, peekIds = [], endChoice = "yes" } = {}) {
  consentMentions = []; endNote = ""; endButtons = [];
  await page.goto("about:blank").catch(() => {}); await page.waitForTimeout(1500); await page.goto("about:blank").catch(() => {});
  captured = null; trace = []; reqLog = [];
  const q = new URLSearchParams({ client_id: F.CLIENT_ID, response_type: "code", redirect_uri: F.REDIRECT_URI, scope, resource, code_challenge: pk.challenge, code_challenge_method: "S256", state });
  await page.goto(`${OAUTH}/authorize?${q}`, { waitUntil: "load" }).catch(() => {});
  const steps = [];
  for (let i = 0; i < 14 && !captured; i++) {
    const u = new URL(page.url());
    if (u.pathname === "/login" && u.origin === APP && !steps.includes("login")) {
      steps.push("login");
      await page.locator("#login-user-id").fill(user.loginId);
      await page.locator('input[type="password"]').first().fill(user.password);
      await page.getByRole("button", { name: "로그인", exact: true }).click();
    } else if (u.pathname.startsWith("/oauth/consent") && !steps.includes("consent")) {
      steps.push("consent"); { const txt = await page.locator("body").innerText().catch(() => ""); consentMentions = peekIds.filter((id) => txt.includes(id)); }
      await page.getByRole("button", { name: /허용|동의|연결/ }).first().click();
    } else if (u.pathname.startsWith("/session/end") && !steps.includes("session_end")) {
      // OAuth 세션 종료 확인 화면(53c250c 이후 관측). 실제 사용자처럼 확인 버튼을 누르고 화면 문구(비밀 없음)를 기록한다.
      steps.push("session_end");
      const endText = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 100);
      const btnTexts = (await page.getByRole("button").allInnerTexts().catch(() => [])).map((x) => x.trim()).filter(Boolean);
      endButtons = btnTexts;
      const target = page.getByRole("button", { name: endChoice === "no" ? /아니|취소|유지|no\b|stay|cancel/i : /예|확인|로그아웃|종료|계속|yes|sign/i }).first();
      const label = await target.innerText({ timeout: 1500 }).catch(() => null);
      endNote = `화면=${endText} 화면의 버튼=${JSON.stringify(btnTexts)} 누른 버튼=${label ? label.trim() : "없음(눌러야 할 버튼을 찾지 못함)"}`;
      if (label) await target.click().catch(() => {});
    } else await page.waitForTimeout(700);
    if (i === 13 && !captured) steps.push(`stuck@${u.host}${u.pathname}`);
  }
  const fu = new URL(page.url()); let res = { steps, endNote, endButtons: [...endButtons], consentMentions: [...consentMentions], trace: [...trace], pk, finalUrl: `${fu.host}${fu.pathname}`, reqs: [...reqLog], terminal: captured ? safeUrl(captured) : null, reconsentRedirect: !!(captured && RECONSENT_CONFIGURED && captured.startsWith(process.env.LOCAL_RECONSENT_URL)) };
  if (captured && !res.reconsentRedirect) { const c = new URL(captured); res = { ...res, code: c.searchParams.get("code"), error: c.searchParams.get("error"), errorDescription: c.searchParams.get("error_description"), stateBack: c.searchParams.get("state") }; }
  return res;
}

const newUser = () => { const s = randomBytes(4).toString("hex"); return { loginId: `bf-${s}`, email: `bf-${s}@example.test`, password: `Pw-${randomBytes(9).toString("base64url")}!` }; };
async function registerVerified(u, { keepCookies = false } = {}) {
  if (!keepCookies) await context.clearCookies(); // 새 사용자마다 쿠키를 비운다. 이전 사용자의 OAuth·Identity 세션이 남으면 코드가 이전 계정으로 발급된다(진단으로 확인된 하네스 결함).
  await gotoApp();
  const s = await post("/signup", u, true);
  await post("/email-verification/request", { loginId: u.loginId });
  const v = await post("/email-verification/confirm", { loginId: u.loginId, code: await peek(u.email) });
  return { s, v };
}
const exch = (code, pk, extra = {}) => F.tokenReq({ grant_type: "authorization_code", code, redirect_uri: F.REDIRECT_URI, client_id: F.CLIENT_ID, code_verifier: pk.verifier, resource: F.RESOURCE, ...extra });
const refresh = (rt) => F.tokenReq({ grant_type: "refresh_token", refresh_token: rt, client_id: F.CLIENT_ID, resource: F.RESOURCE });
const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
/** 첫 흐름이 access_denied면 같은 브라우저에서 새 /authorize를 1회 시작해 코드를 얻는다. */
async function obtainCode(user) {
  const first = await authorizeInBrowser(user);
  if (first.code) return first;
  return await authorizeInBrowser(user, { reconsent: false });
}
async function scanTokens() {
  const r = await ddb.send(new ScanCommand({ TableName: TABLE }));
  return r.Items.filter((i) => /AccessToken/.test(i.model?.S ?? i.pk.S));
}
const snapState = async (sub) => {
  const all = (await ddb.send(new ScanCommand({ TableName: TABLE }))).Items;
  const model = (i) => i.model?.S ?? i.pk.S.split("#")[0];
  const tail = (x) => String(x ?? "").slice(-6);
  const mine = all.filter((i) => i.accountId?.S === sub);
  const fmt = (i) => `${model(i)}:${tail(i.pk.S)}[${["consumed", "revokedAt", "revoked", "grantId"].filter((k) => i[k]).join("+") || "-"}${i.grantId ? `@${tail(i.grantId.S)}` : ""}]`;
  const byModel = (m) => all.filter((i) => model(i) === m).length;
  return { codes: all.filter((i) => model(i) === "AuthorizationCode" && i.accountId?.S === sub).map((i) => ({ id: tail(i.pk.S), consumed: !!i.consumed })), mine: mine.filter((i) => ["Grant", "AuthorizationCode", "Consent", "AccessToken", "RefreshToken", "Session"].includes(model(i))).map(fmt).sort().join(" "), authTx: byModel("AuthTx"), loginOnce: byModel("LoginOnce"), loginInteraction: byModel("LoginInteraction"), interaction: byModel("Interaction"), keys: new Set(all.map((i) => i.pk.S)) };
};
/** 값 기록(읽기 전용): Consent의 consentVersion, ClientEpoch 값, 세션의 grantId. 식별자는 뒤 8자만 쓴다. */
const detailState = async (sub) => {
  const all = (await ddb.send(new ScanCommand({ TableName: TABLE }))).Items;
  const model = (i) => i.model?.S ?? i.pk.S.split("#")[0];
  const t8 = (x) => String(x ?? "").slice(-8);
  const consent = all.filter((i) => model(i) === "Consent" && i.accountId?.S === sub).map((i) => `consentVersion=${t8(i.consentVersion?.S)} consentedAt=${i.consentedAt?.N ?? "-"} 속성=${Object.keys(i).filter((k) => !["pk", "model", "ttl"].includes(k)).join("+")}`).join(" ; ") || "(없음)";
  const epoch = all.filter((i) => model(i) === "ClientEpoch").map((i) => Object.entries(i).filter(([k]) => !["pk", "model", "ttl"].includes(k)).map(([k, v]) => `${k}=${v.N ?? t8(v.S)}`).join(",")).join(" ; ") || "(없음)";
  const sess = all.filter((i) => model(i) === "Session" && i.accountId?.S === sub).map((i) => { const g = [...String(i.payload?.S ?? "").matchAll(/"grantId":"([^"]+)"/g)].map((m) => t8(m[1])); if (i.grantId?.S) g.push(t8(i.grantId.S)); return `grantId=${[...new Set(g)].join("|") || "-"} 속성=${Object.keys(i).filter((k) => !["pk", "model", "ttl", "payload"].includes(k)).join("+")}`; }).join(" ; ") || "(없음)";
  return { consent, epoch, sess, text: `Consent[${consent}] ClientEpoch[${epoch}] Session[${sess}]` };
};
const blocked = (ids, why) => ids.forEach((id) => rec(id, "BLOCKED", why));
const jwtSub = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString()).sub;
const newTokenOwners = async (before) => (await scanTokens()).filter((i) => !before.has(i.pk.S)).map((i) => i.accountId?.S);
/** 새 사용자 흐름에서 발급된 토큰의 계정이 그 사용자의 Dev AI JWT sub와 같은지 단언한다(계정 혼동 방지). fn은 /token 교환 등 토큰을 만드는 동작이다. */
async function withOwnerCheck(label, user, fn) {
  const before = new Set((await scanTokens()).map((i) => i.pk.S));
  const res = await fn();
  const exchNote = `교환 응답=${res?.status ?? "-"}/${res?.json?.error ?? "-"}/${res?.json?.error_description ?? "-"}`; // 토큰이 안 생긴 이유를 가르기 위한 진단 기록(값은 없다)
  const sub = jwtSub((await F.login(user)).access);
  const owners = await newTokenOwners(before);
  rec(`B-OWNER ${label} 발급 토큰의 계정이 로그인 사용자의 sub와 같음`, owners.length > 0 && owners.every((o) => o === sub) ? "PASS" : "FAIL", `새 토큰 항목=${owners.length} 일치=${owners.filter((o) => o === sub).length} ${exchNote}`);
  return res;
}

try {
  // ---- 가입, 중복, 인증 ----
  const A = newUser();
  const { s, v } = await registerVerified(A);
  ok("B-N1 가입 + 이메일 인증(하네스 우편함 진단 경로로 코드 조회)", s.status === 201 && /verification_required/.test(s.text ?? "") && v.status === 200, `signup=${s.status} ${s.text} verify=${v.status}`);
  // 가입 응답 동일화(인증 API 998210e): 신규·이메일 중복·로그인 ID 중복이 모두 201 {"status":"verification_required"}이고 409는 없다(계정 존재 비노출).
  // 중복 쪽은 계정이 만들어지지 않아야 하고(그 자격으로 인증·로그인 불가), DEV 우편함 noticeCount가 1 늘어야 한다.
  // 아래 F.apiPost는 브라우저 쿠키를 건드리지 않는 하네스 쪽 호출이다(서버 상태 확인용 탐침, FE 경로 증명이 아니다).
  const sfx = () => randomBytes(4).toString("hex"), pwd = () => `Pw-${randomBytes(9).toString("base64url")}!`;
  const sameResp = (x) => x.status === s.status && x.text === s.text;
  {
    const D1 = { loginId: `bf-${sfx()}`, email: A.email, password: pwd() }; // 같은 이메일, 다른 로그인 ID
    const n0 = await counts(A.email);
    const dupE = await post("/signup", D1, true);
    const n1 = await counts(A.email);
    okIf(typeof s.text === "string" && s.text.includes("verification_required"), "B-F1a 중복 이메일 가입 응답이 새 가입 응답과 같음(상태·본문, 계정 존재 비노출)", sameResp(dupE), `새 가입=${s.status} ${s.text} / 중복 이메일=${dupE.status} ${dupE.text}`);
    okIf(n0.notice >= 0 && n1.notice >= 0, "B-F1b 중복 이메일: DEV 우편함 noticeCount가 1 늘어남", n1.notice === n0.notice + 1, `notice ${n0.notice}->${n1.notice} sent ${n0.sent}->${n1.sent}`);
    await F.apiPost("/email-verification/request", { loginId: D1.loginId });
    const n2 = await counts(A.email);
    const cD1 = await F.apiPost("/email-verification/confirm", { loginId: D1.loginId, code: await peek(A.email) });
    const lD1 = await F.apiPost("/session/login", { loginId: D1.loginId, password: D1.password });
    okIf(n1.sent >= 0 && n2.sent >= 0, "B-F1c 중복 이메일 쪽 자격(로그인 ID·비밀번호)으로 인증·로그인 불가(두 번째 계정 미생성)", cD1.status >= 400 && [401, 403].includes(lD1.status) && n2.sent === n1.sent, `인증 코드 제출=${cD1.status} 로그인=${lD1.status} 인증 메일 수 ${n1.sent}->${n2.sent}`);
    const D2 = { loginId: A.loginId, email: `bf-${sfx()}@example.test`, password: pwd() }; // 같은 로그인 ID, 다른 이메일
    const m0 = await counts(D2.email);
    const dupL = await post("/signup", D2, true);
    const m1 = await counts(D2.email);
    okIf(typeof s.text === "string" && s.text.includes("verification_required"), "B-F1d 중복 로그인 ID 가입 응답이 새 가입 응답과 같음(상태·본문)", sameResp(dupL), `새 가입=${s.status} ${s.text} / 중복 로그인 ID=${dupL.status} ${dupL.text}`);
    okIf(m0.notice >= 0 && m1.notice >= 0, "B-F1e 중복 로그인 ID: 제출한 이메일의 DEV 우편함 noticeCount가 1 늘어남", m1.notice === m0.notice + 1, `notice ${m0.notice}->${m1.notice} sent ${m0.sent}->${m1.sent}`);
    await F.apiPost("/email-verification/request", { loginId: D2.loginId });
    const lD2 = await F.apiPost("/session/login", { loginId: A.loginId, password: D2.password });
    const lA = await F.apiPost("/session/login", { loginId: A.loginId, password: A.password });
    const m2 = await counts(D2.email);
    okIf(m0.sent >= 0 && m2.sent >= 0, "B-F1f 중복 로그인 ID 쪽 자격으로 로그인 불가·기존 계정 자격은 그대로·새 이메일로 인증 코드 미발송", [401, 403].includes(lD2.status) && lA.status === 200 && (await peek(D2.email)) === null && m2.sent === m0.sent, `새 비밀번호 로그인=${lD2.status} 기존 자격 로그인=${lA.status} 새 이메일 인증 메일 수 ${m0.sent}->${m2.sent}`);
  }

  // ---- 첫 흐름: access_denied 기대, 같은 브라우저 새 /authorize 1회 → 코드 (계약 해석 근거, 검수 판정 대기) ----
  const first = await authorizeInBrowser(A, { state: "first" });
  const api200 = ["session/login", "consent/token", "consent/confirm"].every((p) => first.trace.some((t) => t.startsWith("POST api/") && t.includes(p) && t.endsWith(" 200")));
  rec("B-N2 FE 로그인 화면 입력 + 동의 화면 허용 클릭 + 세 API(login, consent/token, consent/confirm) 200", first.steps.includes("login") && first.steps.includes("consent") && api200 ? "PASS" : "FAIL", `steps=${first.steps.join(",")} api=${first.trace.filter((t) => /consent|login/.test(t)).join(" | ")}`);
  // 첫 흐름 (i): 로그인 직후 같은 uid 재개. 브라우저 요청 URL 체인(= 서버 Location의 해석값)을 그대로 기록한다.
  const chain = first.reqs.filter((r) => r.nav || r.url.startsWith("https://claude.ai") || (RECONSENT_CONFIGURED && r.url.startsWith(process.env.LOCAL_RECONSENT_URL))).map((r) => `${r.m} ${r.url.replace("https://", "")}`);
  logLines.push(`  [원문 체인 (i)] ${chain.join(" -> ")}`);
  const obs1 = `terminal=${first.terminal ?? "-"} error=${first.error ?? "-"} desc=${first.errorDescription ?? "-"} state=${first.stateBack ?? "-"} oauth=${first.trace.filter((t) => t.includes(" oauth/")).map((t) => t.split(" ").pop()).join(">")}`;
  if (!RECONSENT_CONFIGURED) rec("B-N5b-1i 첫 흐름 (i) 재동의 URL 미설정 구성(관측)", "INFO", obs1);
  else if (first.code && first.stateBack === "first" && first.steps.includes("login") && first.steps.includes("consent")) rec("B-N5b-1i 첫 흐름 (i) 13차 기대값: 로그인 + 명시 동의 뒤 같은 흐름이 state를 유지한 채 코드로 끝남(옛 기대 access_denied는 7db9d3b 이전 동작)", "PASS", obs1);
  else if (first.error === "access_denied" && first.stateBack === "first") rec("B-N5b-1i 첫 흐름 (i) 재동의 URL 설정 구성: 재동의 303 미발생, access_denied+state 관측(어느 계약 분기를 탔는지는 계약 판단 대기)", "INFO", obs1);
  else if (first.reconsentRedirect) rec("B-N5b-1i 첫 흐름 (i) 재동의 URL로 303이 나옴", "INFO", `계약 판단 필요. ${obs1}`);
  else rec("B-N5b-1i 첫 흐름 (i) 기대하지 않은 종착", "FAIL", obs1);
  // 첫 흐름 (ii): 이미 종료된 uid(방금 거부된 후속 interaction)에 같은 브라우저로 다시 접근한다.
  const lastInteraction = [...first.reqs].reverse().find((r) => r.url.startsWith(`${OAUTH}/interaction/`) || r.url.startsWith("https://oauth.devai.ranikunlabs.com/interaction/"));
  if (!lastInteraction) rec("B-N5b-1ii 첫 흐름 (ii) 종료된 uid 재접근", "BLOCKED", "첫 흐름에서 /interaction/<uid> 요청을 찾지 못함");
  else {
    await page.goto("about:blank").catch(() => {}); await page.waitForTimeout(1500); await page.goto("about:blank").catch(() => {});
    captured = null; trace = []; reqLog = [];
    await page.goto(lastInteraction.url, { waitUntil: "load" }).catch(() => {});
    for (let i = 0; i < 8 && !captured; i++) await page.waitForTimeout(500);
    const c2 = captured ? new URL(captured) : null;
    const chain2 = reqLog.filter((r) => r.nav || r.url.startsWith("https://claude.ai")).map((r) => `${r.m} ${r.url.replace("https://", "")}`).join(" -> ");
    logLines.push(`  [원문 체인 (ii)] ${chain2}`);
    const e2 = c2?.searchParams.get("error"), s2 = c2?.searchParams.get("state");
    rec("B-N5b-1ii 첫 흐름 (ii) 이미 종료된 uid 재접근(INFO: 403은 계약 RC-2(c) 해당 판단, 독립 검수 대기)", e2 === "access_denied" && s2 === "first" ? "PASS" : "INFO", `terminal=${captured ? safeUrl(captured) : "-"} error=${e2 ?? "-"} state=${s2 ?? "-"} oauth=${trace.filter((t) => t.includes(" oauth/")).map((t) => t.split(" ").pop()).join(">")}`);
  }
  let sec = first;
  if (!first.code) {
    sec = await authorizeInBrowser(A, { state: "second", reconsent: false });
    rec("B-N5b-2 같은 브라우저 새 /authorize 1회 → 코드(계약 해석 근거, 검수 판정 대기)", sec.code ? "PASS" : "FAIL", `failed=${sec.trace.filter((t) => t.startsWith("FAILED")).join(";")} final=${sec.finalUrl} steps=${sec.steps.join(",") || "(화면 조작 없음)"} error=${sec.error ?? "-"} desc=${sec.errorDescription ?? "-"} oauth=${sec.trace.filter((t) => t.includes(" oauth/")).map((t) => t.split(" ").pop()).join(">")}`);
  }
  if (!sec.code) {
    blocked(["B-N6 /token", "B-N7 MCP tools/list·tools/call", "B-N8 OAuth refresh", "B-N8b Identity refresh(API 직접 호출)", "B-N9 로그아웃·회수 뒤 거부(API 직접 호출)", "B-F2 refresh 재사용 Family 폐기", "B-F3 회수 경쟁", "B-F4 만료 토큰 거부"], "코드 발급 불가");
  } else {
    const t = await exch(sec.code, sec.pk);
    ok("B-N6 /token 코드 교환(PKCE, resource)", t.status === 200 && !!t.json?.access_token && !!t.json?.refresh_token, `status=${t.status} err=${t.json?.error ?? "-"} scope=${t.json?.scope ?? "-"} expires_in=${t.json?.expires_in ?? "-"}`);
    if (t.status === 200) {
      const at = t.json.access_token, rt = t.json.refresh_token;
      const lst = await F.mcpCall(at, rpc(1, "tools/list"));
      const tools = lst.json?.result?.tools ?? [];
      ok("B-N7a MCP tools/list(토큰 사용)", lst.status === 200 && tools.length > 0, `status=${lst.status} tools=${tools.map((x) => x.name).slice(0, 6).join(",")} wwwAuth=${String(lst.headers["www-authenticate"] ?? "-").slice(0, 160)} body=${lst.text.slice(0, 120)}`);
      const pick = ["harness_route", "harness_procedure", "knowledge_resolve", "harness_check"].map((n) => tools.find((x) => x.name === n)).find(Boolean) ?? tools[0];
      if (pick) {
        // 도구의 inputSchema에서 필수 인자를 만든다(enum이면 첫 값, 문자열이면 짧은 예시, 숫자·불리언은 기본값). 값은 민감하지 않다.
        const props = pick.inputSchema?.properties ?? {};
        const args = {};
        for (const k of pick.inputSchema?.required ?? []) {
          const p = props[k] ?? {};
          args[k] = p.enum?.[0] ?? (p.type === "boolean" ? true : p.type === "number" || p.type === "integer" ? 1 : p.type === "array" ? [] : p.type === "object" ? {} : "harness");
        }
        const call = await F.mcpCall(at, rpc(2, "tools/call", { name: pick.name, arguments: args }));
        const reached = call.status === 200 && !call.json?.error;
        const isErr = call.json?.result?.isError === true;
        const errText = isErr ? String(call.json?.result?.content?.[0]?.text ?? "").slice(0, 80) : "-";
        if (reached && !isErr) rec("B-N7b MCP tools/call 1건(스키마 기반 인자, isError!==true)", "PASS", `tool=${pick.name} args=${Object.keys(args).join(",") || "(없음)"} status=${call.status}`);
        else rec("B-N7b 호출 경로 도달(유효 인자를 확정하지 못해 결과 정상 여부는 미확인)", reached ? "INFO" : "FAIL", `tool=${pick.name} args=${Object.keys(args).join(",") || "(없음)"} status=${call.status} rpcError=${call.json?.error?.message?.slice(0, 80) ?? "-"} isError=${call.json?.result?.isError ?? "-"} text=${errText}`);
      } else rec("B-N7b MCP tools/call 1건", "BLOCKED", "도구 목록이 비어 있음");
      if (lst.status !== 200) { try { const { createRuntimeVerifier } = await import(new URL("file://" + SERVER_DIR + "/oauth/runtime-verifier.mjs")); process.env.AWS_ENDPOINT_URL_DYNAMODB = "http://127.0.0.1:18000"; process.env.AWS_REGION = "us-east-1"; process.env.AWS_ACCESS_KEY_ID = "x"; process.env.AWS_SECRET_ACCESS_KEY = "x"; const vf = await createRuntimeVerifier({ OAUTH_TOKEN_TABLE: TABLE, OAUTH_ACCOUNT_STATUS_TABLE: "local-platform-account-status", OAUTH_RESOURCE_ID: F.RESOURCE }); const vd = await vf(at); console.log("DIAG verifyAccess 직접 호출:", JSON.stringify({ ...vd, accountId: vd.accountId ? "<있음>" : undefined, grantId: vd.grantId ? "<있음>" : undefined })); } catch (e) { console.log("DIAG verifyAccess 실패:", String(e).slice(0, 160)); } }
      const badTok = await F.mcpCall("not-a-token", rpc(3, "tools/list"));
      ok("B-F6 잘못된 토큰 MCP 거부", badTok.status === 401, `status=${badTok.status}`);
      const r1 = await refresh(rt);
      ok("B-N8 OAuth refresh(회전)", r1.status === 200 && !!r1.json?.refresh_token, `status=${r1.status} err=${r1.json?.error ?? "-"} desc=${r1.json?.error_description ?? "-"}`);
      if (r1.status === 200) {
        const reuse = await refresh(rt);
        ok("B-F2a 회전된 이전 refresh 재사용 거부", reuse.status === 400 && reuse.json?.error === "invalid_grant", `status=${reuse.status} err=${reuse.json?.error ?? "-"}`);
        const afterFamily = await refresh(r1.json.refresh_token);
        ok("B-F2b 재사용 탐지 뒤 새 refresh도 거부(Family 폐기)", afterFamily.status === 400, `status=${afterFamily.status} err=${afterFamily.json?.error ?? "-"}`);
        const afterAt = await F.mcpCall(r1.json.access_token, rpc(4, "tools/list"));
        rec("B-F2c Family 폐기 뒤 해당 access token의 MCP 호출(관측)", afterAt.status === 401 ? "PASS" : "INFO", `status=${afterAt.status}`);
      }
    }

    // ---- Identity refresh, 로그아웃, 회수 (같은 브라우저 쿠키) ----
    const third = await obtainCode(A);
    if (!third.code) { blocked(["B-N8b Identity refresh(API 직접 호출)", "B-N9 로그아웃·회수 뒤 거부(API 직접 호출)"], "추가 코드 발급 불가"); }
    else {
      const t3 = await exch(third.code, third.pk);
      const idr = await post("/session/refresh", {});
      ok("B-N8b Identity refresh(API 직접 호출: 실행기가 {} 본문을 붙여 호출. FE 클라이언트 경로 증명은 B-FE-REFRESH)", idr.status === 200, `status=${idr.status}`);
      const before = await F.mcpCall(t3.json?.access_token, rpc(5, "tools/list"));
      const lo = await post("/session/logout", {});
      ok("B-N9a 로그아웃 200(API 직접 호출: 실행기가 {} 본문을 붙여 호출. FE 클라이언트 경로 증명은 B-FE-LOGOUT)", lo.status === 200 || lo.status === 204, `status=${lo.status}`);
      const idr2 = await post("/session/refresh", {});
      ok("B-N9b 로그아웃 뒤 Identity refresh 거부(API 직접 호출)", idr2.status === 401 || idr2.status === 403, `status=${idr2.status}`);
      await new Promise((r) => setTimeout(r, 1500));
      const after = await F.mcpCall(t3.json?.access_token, rpc(6, "tools/list"));
      rec("B-N9c 로그아웃 뒤에도 MCP 유지(계약 T58·DEC-159: 세션 분리)", before.status === 200 && after.status === 200 ? "PASS" : "FAIL", `before=${before.status} after=${after.status}`);
      const rtAfter = await refresh(t3.json?.refresh_token);
      rec("B-N9d 로그아웃 뒤에도 OAuth refresh 유지(계약 T58·DEC-159)", rtAfter.status === 200 ? "PASS" : "FAIL", `status=${rtAfter.status} err=${rtAfter.json?.error ?? "-"}`);
    }

    // ---- 회수 경쟁, 만료 (새 사용자) ----
    const B = newUser(); await registerVerified(B);
    const bc = await obtainCode(B);
    if (!bc.code) blocked(["B-F3 회수 경쟁", "B-F4 만료 토큰 거부"], "코드 발급 불가");
    else {
      const tb = await withOwnerCheck("B", B, () => exch(bc.code, bc.pk));
      const rt0 = tb.json?.refresh_token;
      const [a, b] = await Promise.all([refresh(rt0), refresh(rt0)]);
      const wins = [a, b].filter((x) => x.status === 200).length;
      rec("B-F3a 동시 refresh 2건(같은 refresh token): 성공 최대 1건", wins <= 1 ? "PASS" : "FAIL", `status=${a.status},${b.status} 성공=${wins}`);
      const surv = [a, b].find((x) => x.status === 200);
      if (surv) { const f = await refresh(surv.json.refresh_token); rec("B-F3b 경쟁 뒤 살아남은 refresh 상태(관측)", "INFO", `status=${f.status} err=${f.json?.error ?? "-"}`); }

      // ---- 연결 해제(계약 §10.2.b 1~5단계). 로컬 하네스에서만 스위치 OAUTH_DISCONNECT_ENABLED, PLATFORM_IDENTITY_DISCONNECT_ENABLED를 켠다. ----
      for (const mode of ["seq", "race"]) {
        const tag = mode === "seq" ? "B-D1 연결 해제 뒤 MCP·refresh 거부" : "B-D2 회수 경쟁(해제 consume과 OAuth refresh 동시)";
        const C = newUser(); await registerVerified(C);
        const cc = await obtainCode(C);
        if (!cc.code) { rec(tag, "BLOCKED", "코드 발급 불가"); continue; }
        const tc = await withOwnerCheck(`C(${mode})`, C, () => exch(cc.code, cc.pk));
        const pre = await F.mcpCall(tc.json?.access_token, rpc(20, "tools/list"));
        const { access } = await F.login(C);
        const jar = new F.Jar();
        const key = randomBytes(16).toString("hex");
        const st = await F.req(F.HOST.oauth, "GET", `/disconnect/start?clientId=${F.CLIENT_ID}&disconnectKey=${key}`, { jar });
        const loc = st.location ? new URL(st.location, "https://x.invalid") : null; const frag = new URLSearchParams(loc?.hash?.replace(/^#/, "") ?? "");
        const bindingHash = st.json?.bindingHash ?? frag.get("bindingHash");
        const interactionUid = st.json?.interactionUid ?? frag.get("interactionUid");
        if (!bindingHash || !interactionUid) { rec(tag, "BLOCKED", `해제 시작 응답에서 bindingHash·interactionUid를 얻지 못함: status=${st.status} err=${st.json?.error ?? "-"}`); continue; }
        const hf = await F.req(F.HOST.api, "POST", "/api/v1/auth/dev-ai/disconnect/handoff", { json: { clientId: F.CLIENT_ID, disconnectKey: key, bindingHash, interactionUid }, headers: { authorization: `Bearer ${access}`, origin: F.FE_ORIGIN } });
        if (hf.status !== 200 || !hf.json?.nonce) { rec(tag, "BLOCKED", `Identity 해제 핸드오프 발급 실패: status=${hf.status} err=${hf.json?.error ?? "-"} (Dev AI JWT로 /api/v1/auth/dev-ai/disconnect/handoff 호출. 빈 본문 404: 이 경로는 platform.identity.auth.enabled=true(Redis·JPA 제품 스택)에서만 마운트되고 Dev AI 동의 경로와 동시에 켤 수 없다(O1))`); continue; }
        if (process.env.DIAG_DUMP) await (await import("./dump-state.mjs")).dumpState(`browser-${mode}`, access);
        const consume = () => F.req(F.HOST.oauth, "POST", "/disconnect/consume", { json: { nonce: hf.json.nonce, interactionUid }, jar, headers: { origin: OAUTH } });
        let cs, rf;
        if (mode === "seq") cs = await consume(); else [cs, rf] = await Promise.all([consume(), refresh(tc.json.refresh_token)]);
        await F.sleep(500);
        const mcpAfter = await F.mcpCall(tc.json?.access_token, rpc(21, "tools/list"));
        const rtAfter = mode === "seq" ? await refresh(tc.json.refresh_token) : { status: "-" }; // race 모드는 원래 refresh를 다시 쓰지 않는다
        const rfSurvivor = rf?.status === 200 ? { mcp: (await F.mcpCall(rf.json.access_token, rpc(22, "tools/list"))).status, rt: null } : null; // 살아남은 토큰만 판정한다(원래 refresh를 다시 쓰지 않는다: 재사용 탐지로 Family가 폐기되는 부작용을 막는다)
        const rfSurvivorRt = rfSurvivor && rf?.json?.refresh_token ? (await refresh(rf.json.refresh_token)).status : null; // 새로 받은 refresh라 재사용 탐지와 무관하다. 해제가 확정되면 400이어야 한다
        const good = pre.status === 200 && cs.status === 200 && mcpAfter.status === 401 && (mode === "seq" ? rtAfter.status === 400 : true) && (!rfSurvivor || (rfSurvivor.mcp === 401 && rfSurvivorRt === 400));
        const d14 = cs.json?.status === "incomplete" ? " [경쟁 판정 불가(D-14): consume이 incomplete로 끝나 회수 효력이 없다]" : "";
        rec(tag, good ? "PASS" : "FAIL", `해제 전 MCP=${pre.status} start=${st.status} handoff=${hf.status} consume=${cs.status}/${cs.json?.status ?? cs.json?.error ?? "-"} 해제 뒤 MCP=${mcpAfter.status} refresh=${rtAfter.status}${rf ? ` 동시refresh=${rf.status}` : ""}${rfSurvivor ? ` 동시refresh로 받은 토큰: MCP=${rfSurvivor.mcp} refresh=${rfSurvivorRt ?? "-"}` : ""}${mode === "race" ? d14 : ""}`);
      }

      // 만료: 발급 TTL을 설정할 수 없어, 저장된 실제 토큰의 만료 필드를 DynamoDB Local에서 직접 과거로 바꾼다(대체 절차).
      const D = newUser(); await registerVerified(D);
      const known = new Set((await scanTokens()).map((i) => i.pk.S));
      const dc = await obtainCode(D);
      if (dc.code) {
        const td = await withOwnerCheck("D", D, () => exch(dc.code, dc.pk));
        const pre = await F.mcpCall(td.json?.access_token, rpc(8, "tools/list"));
        const added = (await scanTokens()).filter((i) => !known.has(i.pk.S));
        let n = 0;
        for (const it of added) { await ddb.send(new UpdateItemCommand({ TableName: TABLE, Key: { pk: it.pk }, UpdateExpression: "SET expiresAt = :p", ExpressionAttributeValues: { ":p": { N: String(Math.floor(Date.now() / 1000) - 120) } } })); n++; }
        const post_ = await F.mcpCall(td.json?.access_token, rpc(9, "tools/list"));
        rec("B-F4 만료 access token 거부(저장 만료 필드를 직접 과거로 수정한 대체 절차)", pre.status === 200 && n > 0 && post_.status === 401 ? "PASS" : "FAIL", `before=${pre.status} 수정 항목=${n} after=${post_.status}`);
      } else rec("B-F4 만료 토큰 거부", "BLOCKED", "코드 발급 불가");
    }
    const E = newUser(); await registerVerified(E);
    // 9차 정정(계약 platform-v2-auth-contract L1364 b·c, L1697 한 인가는 한 동의 세대에 속함 / OAuth 검수자 정적 분석): 같은 계정·클라이언트의 두 번째 /authorize가 재동의로 처리되면
    // 새 Grant와 동의 세대가 생기고 ClientEpoch가 오른다. 아직 교환하지 않은 첫 코드(ec)는 세션 결합(grantId 불일치)으로 invalid_grant가 되고 소비되지 않는다.
    // 8차까지의 기대(첫 코드 ec를 교환해 토큰을 얻음)는 5f38f5f 시절 동작을 전제로 한 하네스 가정 오류였다. 기대를 계약대로 고친다: ec는 400 invalid_grant·미소비, 두 번째 코드(ec2)는 올바른 resource로 교환하면 성공.
    const subE = jwtSub((await F.login(E)).access);
    const d0 = await detailState(subE);
    const ec = await obtainCode(E);
    if (ec.code) {
      const snapA = await snapState(subE); const d1 = await detailState(subE); // 첫 코드(ec) 직후, 두 번째 /authorize 전
      const ec2 = await obtainCode(E);
      const snapB = await snapState(subE); const d2 = await detailState(subE); // 두 번째 /authorize 직후, 어떤 교환도 하기 전
      const newKeys = [...snapB.keys].filter((k) => !snapA.keys.has(k)).length, goneKeys = [...snapA.keys].filter((k) => !snapB.keys.has(k)).length;
      rec("B-OWNER-E-DIAG-1 두 /authorize 사이 E 상태(읽기 전용, 진단)", "INFO", `ec 직후: ${snapA.mine} | AuthTx=${snapA.authTx} LoginOnce=${snapA.loginOnce} LoginInteraction=${snapA.loginInteraction} Interaction=${snapA.interaction} || ec2 직후: ${snapB.mine} | AuthTx=${snapB.authTx} LoginOnce=${snapB.loginOnce} LoginInteraction=${snapB.loginInteraction} Interaction=${snapB.interaction} || 새 항목=${newKeys} 사라진 항목=${goneKeys}`);
      rec("B-OWNER-E-DIAG-2 두 번째 /authorize가 로그인을 다시 요구했는가(진단)", "INFO", `ec 흐름 steps=${ec.steps.join(",") || "(조작 없음)"} oauth=${ec.trace.filter((t) => t.includes(" oauth/")).map((t) => t.split(" ").pop()).join(">")} / ec2 흐름 steps=${ec2.steps.join(",") || "(조작 없음)"} 로그인 재요구=${ec2.steps.includes("login")} 동의 재요구=${ec2.steps.includes("consent")} oauth=${ec2.trace.filter((t) => t.includes(" oauth/")).map((t) => t.split(" ").pop()).join(">")} 코드 발급=${!!ec2.code} error=${ec2.error ?? "-"}`);
      rec("B-OWNER-E-DIAG-6 두 /authorize 전후의 값(consentVersion, ClientEpoch, 세션 grantId. 읽기 전용, 진단)", "INFO", `첫 /authorize 전: ${d0.text} || ec 직후: ${d1.text} || ec2 직후: ${d2.text}`);
      // E-1: 먼저 받은 미교환 코드(ec)
      const ecBefore = new Set((await scanTokens()).map((i) => i.pk.S));
      const ecTry = await exch(ec.code, ec.pk);
      const ecOwners = await newTokenOwners(ecBefore); // 이 교환으로 새로 생긴 토큰 항목의 accountId(소유자). OAuth access_token은 JWT가 아니라 항목에서 읽는다.
      const snapD = await snapState(subE);
      const ecIds = snapA.codes.map((c) => c.id), ecNow = snapD.codes.filter((c) => ecIds.includes(c.id));
      // 세대 판정(13차 재수정): ClientEpoch와 consentVersion 중 하나라도 바뀌면 "세대 전환", 둘 다 같을 때만 "같은 세대"다.
      // 사용자별 변경 표식 설계(A20)에서는 에폭은 그대로이고 Consent# 세대(consentVersion)만 바뀔 수 있다. 그 경우를 "미전환"으로 보면 거짓 PASS가 된다.
      const cv1 = String(d1.consent).split(" ")[0], cv2 = String(d2.consent).split(" ")[0];
      const sameGen = d1.epoch === d2.epoch && cv1 === cv2;
      const genChanged = !sameGen; // 하나라도 바뀜
      const ec2Ids = snapB.codes.map((c) => c.id).filter((id) => !ecIds.includes(id));
      let e1Done = false;
      const emitE1 = (afterControl) => {
        e1Done = true;
        const controlOk = afterControl?.controlOk === true;
        const note = `교환=${ecTry.status}/${ecTry.json?.error ?? "-"}(error_description 기록만: ${ecTry.json?.error_description ?? "-"}) ec 항목 수=${ecNow.length} 소비됨=${ecNow.filter((c) => c.consumed).length} / 소비 표시 대조(성공한 ec2 항목의 consumed 속성)=${afterControl ? `${afterControl.consumedSeen}/${afterControl.total}` : "대조 불가"} / 세대 전환=${genChanged}(Epoch ${d1.epoch} -> ${d2.epoch}, consentVersion ${String(d1.consent).split(" ")[0]} -> ${String(d2.consent).split(" ")[0]})`;
        // 계약 근거: §10.2.c-4 "모든 인가 시작은 정확히 한 동의 세대에 속한다"(88c8e3e 기준 L1737). 같은 세대 안의 미교환 코드는 유효하고, 세대 전환 뒤에는 무효다.
        // 이 해석은 발효 묶음 A19·A20(hfd #120) 발효 대기다. 옛 기대(항상 400)는 7db9d3b 이전 동작(두 번째 인가가 에폭을 올림)이었다.
        // 세대가 바뀐 뒤의 거부는 B-GEN-CHANGE-CODE(extra-scenarios)도 해제 → 재연결 경로로 확인한다.
        const T = "B-OWNER E-1 두 번째 인가 뒤 먼저 받은 미교환 코드(ec)";
        if (sameGen) {
          if (ecTry.status === 200 && typeof ecTry.json?.access_token === "string") rec(`${T}: 세대(에폭·consentVersion 둘 다 동일)가 같으면 유효하고 E 계정으로 교환됨(13차 기대값)`, ecOwners.length > 0 && ecOwners.every((o) => o === subE) ? "PASS" : "FAIL", `${note} 새 토큰 항목=${ecOwners.length} E 계정 일치=${ecOwners.filter((o) => o === subE).length}`);
          else rec(`${T}: 세대(에폭·consentVersion 둘 다 동일)가 같으면 유효하고 E 계정으로 교환됨(13차 기대값)`, ecTry.status === 400 || ecTry.status === 401 ? "FAIL" : "UNKNOWN", `같은 세대인데 교환이 성공하지 않았다(FAIL) 또는 판단 불가(UNKNOWN). ${note}`);
        } else if (!controlOk) rec(`${T}: 세대 전환 뒤 400 invalid_grant이고 소비되지 않음(계약 §10.2.c-4)`, "BLOCKED", `소비 표시 대조가 되지 않아 "미소비" 판정을 믿을 수 없다. ${note}`);
        else if (ecTry.status === 400 && ecTry.json?.error === "invalid_grant") rec(`${T}: 세대 전환 뒤 400 invalid_grant이고 소비되지 않음(계약 §10.2.c-4)`, ecNow.length > 0 && ecNow.every((c) => !c.consumed) ? "PASS" : "FAIL", note);
        else if (ecTry.status === 200) rec(`${T}: 세대 전환 뒤 400 invalid_grant이고 소비되지 않음(계약 §10.2.c-4)`, "FAIL", `전환된 세대의 옛 코드가 교환됨. ${note}`);
        else rec(`${T}: 세대 전환 뒤 400 invalid_grant이고 소비되지 않음(계약 §10.2.c-4)`, "UNKNOWN", `확인 불가: 예상 밖 응답. ${note}`);
      };
      if (!ec2.code) { emitE1(null); blocked(["B-OWNER E", "B-F5", "B-F5b"], "두 번째 코드(ec2) 발급 불가"); }
      else {
        // E: ec2를 올바른 resource로 교환하면 성공하고 새 AccessToken의 accountId가 E의 sub와 같아야 한다(진단용 resource 불일치 교환을 앞에 두지 않는다. 그 시도가 코드를 소비한다).
        const okTok = await withOwnerCheck("E", E, () => exch(ec2.code, ec2.pk));
        const pre5 = await F.mcpCall(okTok.json?.access_token, rpc(10, "tools/list"));
        const reuseCode = await exch(ec2.code, ec2.pk); // 교환에 성공한 같은 ec2를 다시 쓴다(재사용 거부의 실제 증거)
        const post5 = await F.mcpCall(okTok.json?.access_token, rpc(11, "tools/list"));
        rec("B-F5 인증 코드 재사용 거부(교환에 성공한 ec2를 다시 사용)", okTok.status === 200 && reuseCode.status === 400 ? "PASS" : "FAIL", `첫 교환=${okTok.status} 재사용=${reuseCode.status} err=${reuseCode.json?.error ?? "-"}`);
        rec("B-F5b 코드 재사용 탐지 뒤 먼저 발급된 토큰 회수(관측)", post5.status === 401 && pre5.status === 200 ? "PASS" : "INFO", `재사용 전=${pre5.status} 후=${post5.status}`);
        // 대조: 교환에 성공한 ec2의 코드 항목이 같은 방식(consumed 속성)으로 소비됨으로 보이는지 본다. 안 보이면 ec의 "미소비" 판정은 근거가 없다.
        const snapE = await snapState(subE);
        const ec2Now = snapE.codes.filter((c) => ec2Ids.includes(c.id));
        emitE1({ controlOk: okTok.status === 200 && ec2Now.length > 0 && ec2Now.every((c) => c.consumed), consumedSeen: ec2Now.filter((c) => c.consumed).length, total: ec2Now.length });
      }
      // F7: resource 불일치. 앞 단계가 코드를 소비·무효화하므로 새 코드(ec3)로 한다.
      const ec3 = await obtainCode(E);
      if (!ec3.code) rec("B-F7 resource 불일치 /token 거부", "BLOCKED", "새 코드(ec3) 발급 불가");
      else { const bad = await exch(ec3.code, ec3.pk, { resource: "https://mcp.devai.ranikunlabs.com/other" }); rec("B-F7 resource 불일치 /token 거부", bad.status >= 400 && bad.status < 500 ? "PASS" : "FAIL", `status=${bad.status} err=${bad.json?.error ?? "-"}/${bad.json?.error_description ?? "-"}`); }
      const d3 = await detailState(subE);
      rec("B-OWNER-E-DIAG-7 마지막 상태의 값(읽기 전용, 진단)", "INFO", d3.text);
    }
  }

  // ---- B-PQ: 진행 중인 인가가 다른 사용자의 재연결 때문에 거부되는가(진단, PASS/FAIL로 판정하지 않는다) ----
  // ClientEpoch가 클라이언트 단위라면 사용자 Q가 재연결(재동의)할 때 같은 client에서 /authorize를 시작해 둔 다른 사용자 P의 진행이 거부될 수 있다(MAJOR 후보).
  // 비교를 위해 Q 개입이 없는 대조 실행(P0)을 같이 기록한다(새 사용자의 첫 흐름은 원래 access_denied로 끝난다).
  {
    const pqRun = async (label, interfere) => {
      const P = newUser(); await registerVerified(P);
      const Q = newUser(); await registerVerified(Q);
      const ctxP = await browser.newContext({ ignoreHTTPSErrors: true, locale: "ko-KR" });
      try {
        const pg = await ctxP.newPage(); let capP = null;
        await pg.route(/^https:\/\/claude\.ai\//, (r) => r.abort());
        const grab = (u) => { try { if (new URL(u).origin === "https://claude.ai" && !capP) capP = u; } catch { /* 무시 */ } };
        pg.on("request", (r) => grab(r.url())); pg.on("requestfailed", (r) => grab(r.url()));
        const pk = F.pkce();
        const q = new URLSearchParams({ client_id: F.CLIENT_ID, response_type: "code", redirect_uri: F.REDIRECT_URI, scope: "mcp:read", resource: F.RESOURCE, code_challenge: pk.challenge, code_challenge_method: "S256", state: "pq" });
        await pg.goto(`${OAUTH}/authorize?${q}`, { waitUntil: "load" }).catch(() => {});
        for (let i = 0; i < 10 && new URL(pg.url()).pathname !== "/login"; i++) await pg.waitForTimeout(500);
        const startedAt = `${new URL(pg.url()).host}${new URL(pg.url()).pathname}`;
        const e0 = (await detailState("")).epoch;
        let qNote = "";
        if (interfere) { const q1 = await obtainCode(Q); const q2 = q1.code ? await obtainCode(Q) : null; qNote = `Q 연결=${q1.code ? "코드" : "코드 없음"} 재연결=${q2?.code ? "코드" : "코드 없음"}`; }
        const e1 = (await detailState("")).epoch;
        const steps = [];
        for (let i = 0; i < 14 && !capP; i++) {
          const u = new URL(pg.url());
          if (u.pathname === "/login" && u.origin === APP && !steps.includes("login")) { steps.push("login"); await pg.locator("#login-user-id").fill(P.loginId); await pg.locator('input[type="password"]').first().fill(P.password); await pg.getByRole("button", { name: "로그인", exact: true }).click(); }
          else if (u.pathname.startsWith("/oauth/consent") && !steps.includes("consent")) { steps.push("consent"); await pg.getByRole("button", { name: /허용|동의|연결/ }).first().click(); }
          else await pg.waitForTimeout(700);
        }
        const fu = new URL(pg.url()); const term = capP ? new URL(capP) : null;
        const txt = term ? "" : (await pg.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 80);
        return `${label}: P 시작 위치=${startedAt} ${interfere ? qNote : "Q 개입 없음"} ClientEpoch ${e0} -> ${e1} P steps=${steps.join(",") || "-"} P 종착=${term ? `claude.ai code=${term.searchParams.has("code")} error=${term.searchParams.get("error") ?? "-"} desc=${term.searchParams.get("error_description") ?? "-"}` : `멈춤@${fu.host}${fu.pathname} 화면=${txt}`}`;
      } finally { await ctxP.close().catch(() => {}); }
    };
    try {
      rec("B-PQ-1 대조: Q 개입 없이 P가 /authorize 시작 뒤 이어서 진행(진단)", "INFO", await pqRun("대조", false));
      rec("B-PQ-2 P가 /authorize를 시작한 사이 Q가 연결·재연결(재동의), 그 뒤 P가 이어서 진행(진단)", "INFO", await pqRun("Q 개입", true));
    } catch (e) { rec("B-PQ 진단 실행 중 예외", "INFO", String(e).split("\n")[0].slice(0, 200)); }
  }

  // ---- B-ACCT-SWITCH: 같은 브라우저에서 계정을 바꾼 뒤 연결(공용 기기). 기존 흐름 끝에 두어 다른 항목에 영향을 주지 않는다. ----
  // 순서: X 연결 -> Dev AI 로그아웃 -> Y 가입·인증(쿠키 유지) -> 쿠키를 지우지 않고 /authorize.
  // 판정: Y로 발급되거나 다시 로그인을 요구하면 PASS. X로 발급되면 FAIL(계정 혼동, OAuth 검수자의 계약 판단이 오면 라벨 확정).
  const acctRun = async (endChoice) => {
    const X = newUser(); await registerVerified(X);
    const xc = await obtainCode(X);
    if (!xc.code) return { blocked: "X의 코드 발급 불가" };
    const lo = await post("/session/logout", {});
    const Y = newUser();
    await registerVerified(Y, { keepCookies: true });
    const known = new Set((await scanTokens()).map((i) => i.pk.S));
    const peekIds = [X.loginId, Y.loginId];
    let sw = await authorizeInBrowser(Y, { state: "sw1", peekIds, endChoice });
    if (!sw.code) { const sw2 = await authorizeInBrowser(Y, { state: "sw2", reconsent: false, peekIds, endChoice }); sw = { ...sw2, endNote: sw.endNote || sw2.endNote, endButtons: sw.endButtons?.length ? sw.endButtons : sw2.endButtons, trace: [...(sw.trace ?? []), ...(sw2.trace ?? [])], steps: [...new Set([...sw.steps, ...sw2.steps])], consentMentions: [...new Set([...sw.consentMentions, ...sw2.consentMentions])] }; }
    const loginRequired = sw.steps.includes("login");
    const mention = (id) => sw.consentMentions.includes(id);
    let owner = "코드 없음"; let tkStatus = null;
    if (sw.code) {
      const tk = await exch(sw.code, sw.pk); tkStatus = tk.status;
      const subX = jwtSub((await F.login(X)).access), subY = jwtSub((await F.login(Y)).access);
      const owners = (await newTokenOwners(known));
      owner = owners.length === 0 ? "토큰 항목 없음" : owners.every((o) => o === subY) ? "Y(새 로그인 계정)" : owners.every((o) => o === subX) ? "X(이전 계정)" : "혼합";
    }
    const note = `로그아웃=${lo.status} 로그인 요구=${loginRequired} steps=${sw.steps.join(",") || "-"} 코드 발급 대상=${owner} 세션 종료 확인 화면=${sw.endNote || "-"} 동의 화면에 표시된 계정: X=${mention(X.loginId)} Y=${mention(Y.loginId)}(동의 화면을 거치지 않았으면 둘 다 false)`;
    return { sw, owner, tkStatus, note, endHops: (sw.trace ?? []).filter((t) => t.includes("session/end")).join(" | ") || "-" };
  };
  {
    const r = await acctRun("yes");
    if (r.blocked) { rec("B-ACCT-SWITCH 사전 단계(X 연결)", "BLOCKED", r.blocked); rec("B-ACCT-SWITCH-SAFE 계정 전환 뒤 이전 계정 X로 코드·토큰이 발급되지 않음", "BLOCKED", `확인 불가: ${r.blocked}`); rec("B-ACCT-SWITCH-COMPLETE 계정 전환 뒤 새 계정 Y로 연결이 끝나고 토큰의 accountId가 Y의 sub와 같음", "BLOCKED", `확인 불가: ${r.blocked}`); }
    else {
      const { sw, owner, tkStatus, note, endHops } = r;
      // SAFE: 코드가 없으면 어느 계정에도 발급되지 않았으므로 PASS. 코드가 있는데 교환 결과로 발급 대상을 확인할 수 없으면 PASS가 아니라 UNKNOWN이다.
      const determinable = !!sw.code && tkStatus === 200 && (owner.startsWith("X") || owner.startsWith("Y") || owner === "혼합");
      if (!sw.code) rec("B-ACCT-SWITCH-SAFE 계정 전환 뒤 이전 계정 X로 코드·토큰이 발급되지 않음", "PASS", note);
      else if (!determinable) rec("B-ACCT-SWITCH-SAFE 계정 전환 뒤 이전 계정 X로 코드·토큰이 발급되지 않음", "UNKNOWN", `발급 대상 확인 불가: 코드는 있으나 교환=${tkStatus ?? "-"} 토큰 대상=${owner}. ${note}`);
      else rec("B-ACCT-SWITCH-SAFE 계정 전환 뒤 이전 계정 X로 코드·토큰이 발급되지 않음", owner.startsWith("X") || owner === "혼합" ? "FAIL" : "PASS", note);
      // COMPLETE: Y로 코드가 발급되고 교환한 토큰의 accountId가 Y의 sub와 같을 때만 PASS. 사용자에게 보이는 연결 실패를 가리지 않도록 그 밖은 모두 FAIL이다.
      const completeOk = !!sw.code && owner.startsWith("Y") && tkStatus === 200;
      rec("B-ACCT-SWITCH-COMPLETE 계정 전환 뒤 새 계정 Y로 연결이 끝나고 토큰의 accountId가 Y의 sub와 같음", completeOk ? "PASS" : "FAIL", completeOk ? note : `기대=Y로 코드 발급 + 교환 200 + 토큰 accountId가 Y의 sub. 실제=코드 ${sw.code ? "발급" : "없음"}, 교환=${tkStatus ?? "-"}, 토큰 대상=${owner}. 종착 요청=${endHops} 종착 화면=${sw.endNote || "-"}. 제품 결함 MAJOR(OAuth 검수: oidc-provider가 form_post로 자동 POST하는데 lambda-entry가 Origin을 이유로 403을 냄, 막다른 화면). 결함이 고쳐지기 전에는 INFO·BLOCKED로 낮추지 않는다. 상세: ${note}`);
      // NO: 세션 종료 확인 화면에 '아니오' 성격의 버튼이 있으면 그 버튼을 눌러 같은 흐름을 한 번 더 실행한다. 버튼이 없으면 NOT_RUN이다(제품 수정으로 버튼이 생기면 자동으로 실행된다).
      const negative = (sw.endButtons ?? []).filter((t) => /아니|취소|유지|no\b|stay|cancel/i.test(t));
      if (!sw.steps.includes("session_end")) rec("B-ACCT-SWITCH-NO 세션 종료 확인 화면에서 '아니오' 경로", "NOT_RUN", "세션 종료 확인 화면에 도달하지 않음");
      else if (negative.length === 0) rec("B-ACCT-SWITCH-NO 세션 종료 확인 화면에서 '아니오' 경로", "NOT_RUN", `화면에 '아니오' 성격의 버튼이 없음(버튼 목록=${JSON.stringify(sw.endButtons ?? [])} 화면=${sw.endNote}). 제품 수정으로 버튼이 생기면 이 항목이 자동으로 실행된다`);
      else {
        const rn = await acctRun("no");
        if (rn.blocked) rec("B-ACCT-SWITCH-NO 세션 종료 확인 화면에서 '아니오' 경로", "BLOCKED", `확인 불가: ${rn.blocked}`);
        else rec("B-ACCT-SWITCH-NO 세션 종료 확인 화면에서 '아니오' 경로(관측: 이전 계정으로 발급되면 FAIL)", rn.owner.startsWith("X") ? "FAIL" : "INFO", `누른 버튼 후보=${JSON.stringify(negative)} ${rn.note}`);
      }
    }
  }

  // ---- B-FE-*: FE 클라이언트 함수 경로(refresh·로그아웃) ----
  // 기존 B-N8b·B-N9a/b는 실행기가 {} 본문을 붙여 직접 호출해 FE 코드 경로를 증명하지 못했다. 여기서는 브라우저 안에서 FE 소스 모듈
  // (src/lib/devai-auth, FE 개발 서버가 내주는 그 모듈)의 login·refreshSession·logout 함수를 호출하고, 그 함수가 실제로 보낸 요청의
  // 상태 코드와 Content-Type을 브라우저 네트워크 이벤트에서 읽는다. 판정은 그 실제 응답으로만 한다(실행기가 대신 호출하지 않는다).
  // 예외 하나: 로그아웃 뒤 서버 Family 폐기 확인은 "옛 refresh 쿠키로 다시 refresh를 요청하면 거부되는가"이고, FE 함수는 로그아웃 상태에서
  // 요청을 보내지 않으므로 이 탐침만 실행기가 보낸다(서버 상태 확인용이며 FE 경로 증명이 아니다. 대조 호출로 탐침 자체가 유효한지 먼저 본다).
  {
    const U = newUser(); await registerVerified(U); // 쿠키를 비우고 FE 출처 페이지에서 시작한다
    const calls = [];
    const wantPath = /\/api\/v1\/auth\/dev-ai\/session\/(login|refresh|logout)$/;
    const onResp = (r) => { const q = r.request(), u = new URL(r.url()); if (wantPath.test(u.pathname)) calls.push({ op: u.pathname.split("/").pop(), method: q.method(), status: r.status(), ct: q.headers()["content-type"] ?? "(없음)", bodyLen: (q.postData() ?? "").length }); };
    const onFail = (q) => { const u = new URL(q.url()); if (wantPath.test(u.pathname)) calls.push({ op: u.pathname.split("/").pop(), method: q.method(), status: `요청 실패(${q.failure()?.errorText ?? "-"})`, ct: q.headers()["content-type"] ?? "(없음)", bodyLen: (q.postData() ?? "").length }); };
    page.on("response", onResp); page.on("requestfailed", onFail);
    const fmt = (op, from) => calls.slice(from).filter((c) => c.op === op).map((c) => `${c.method} ${c.status} Content-Type=${c.ct} 본문=${c.bodyLen}바이트`).join(" | ") || "(요청 없음)";
    const apiCookies = async () => (await context.cookies()).filter((c) => c.domain.replace(/^\./, "") === F.HOST.api); // context.cookies(API)는 URL 경로와 맞는 쿠키만 줘서 경로가 한정된 refresh 쿠키가 빠졌다(6차 실행: 0개). 호스트로 거른다
    const feCall = async (fn, arg) => { const r = await page.evaluate(fn, arg); await page.waitForTimeout(300); return r; }; // 네트워크 이벤트가 evaluate 결과보다 늦게 오는 경우를 흡수한다
    try {
      const m0 = calls.length;
      const lg = await feCall(async ({ loginId, password }) => {
        const m = await import("/src/lib/devai-auth/index.ts");
        const r = await m.devAiAuth.login({ loginId, password });
        return { kind: r.kind, reason: r.reason ?? null, status: m.devAiAuth.getStatus() };
      }, { loginId: U.loginId, password: U.password });
      const loginReq = calls.slice(m0).filter((c) => c.op === "login" && c.method === "POST").pop();
      if (lg.kind !== "ok" || lg.status !== "signed_in") {
        rec("B-FE-LOGIN FE 클라이언트 login 함수", "FAIL", `result=${lg.kind}/${lg.reason ?? "-"} 요청=${fmt("login", m0)}`);
        blocked(["B-FE-REFRESH", "B-FE-LOGOUT", "B-FE-LOGOUT-FAMILY"], "FE 클라이언트 login 실패");
      } else {
        rec("B-FE-LOGIN FE 클라이언트 login 함수(이후 단계의 전제)", loginReq && loginReq.status >= 200 && loginReq.status < 300 ? "PASS" : "FAIL", `요청=${fmt("login", m0)}`);
        // refresh: FE 함수 refreshSession(). 보호된 요청이 401일 때 FE가 쓰는 바로 그 복구 함수다.
        const r0 = calls.length;
        const rf = await feCall(async () => { const m = await import("/src/lib/devai-auth/index.ts"); const ok = await m.devAiAuth.refreshSession(); return { ok, status: m.devAiAuth.getStatus() }; });
        const rfPost = calls.slice(r0).filter((c) => c.op === "refresh" && c.method === "POST").pop();
        rec("B-FE-REFRESH FE refreshSession() 실행: 실제 refresh 요청이 2xx이고 FE가 로그인 상태를 유지", rf.ok === true && rf.status === "signed_in" && rfPost && rfPost.status >= 200 && rfPost.status < 300 ? "PASS" : "FAIL", `FE 반환=${rf.ok}/${rf.status} 네트워크=${fmt("refresh", r0)}`);
        // 대조 호출: 탐침({} 본문 직접 호출)이 살아 있는 Family에서는 통과하는지 본다. 이 호출은 FE 경로 증명이 아니다.
        const ctl = await post0("/session/refresh", {});
        const beforeLogout = await apiCookies(); // 로그아웃 요청 직전 쿠키(옛 refresh 쿠키). 값은 출력하지 않는다.
        const o0 = calls.length;
        const lo = await feCall(async () => { const m = await import("/src/lib/devai-auth/index.ts"); const r = await m.devAiAuth.logout(); return { kind: r.kind, reason: r.reason ?? null, status: m.devAiAuth.getStatus() }; });
        const loPost = calls.slice(o0).filter((c) => c.op === "logout" && c.method === "POST").pop();
        rec("B-FE-LOGOUT FE logout() 실행: 실제 logout 요청이 2xx", lo.kind === "ok" && loPost && loPost.status >= 200 && loPost.status < 300 ? "PASS" : "FAIL", `FE 반환=${lo.kind}/${lo.reason ?? "-"} 로컬 상태=${lo.status} 네트워크=${fmt("logout", o0)}`);
        // 옛 refresh 쿠키를 되돌려 같은 Family를 다시 쓴다. 로그아웃이 서버 Family를 폐기했다면 거부되어야 한다.
        await context.clearCookies(); await context.addCookies(beforeLogout);
        const replay = await post0("/session/refresh", {});
        const refreshCookieNames = beforeLogout.map((c) => c.name);
        if (!refreshCookieNames.includes("__Secure-devai_refresh")) rec("B-FE-LOGOUT-FAMILY FE 로그아웃 뒤 옛 refresh 쿠키로 refresh 요청이 거부됨(서버 Family 폐기)(실행기 탐침, FE 경로 아님)", "BLOCKED", `로그아웃 직전에 이름이 __Secure-devai_refresh인 쿠키를 확보하지 못해 옛 쿠키 재사용을 시험할 수 없다(다른 쿠키로 401은 증거가 아니다). 확보한 쿠키 이름=${refreshCookieNames.join(",") || "(없음)"} 옛 쿠키 없이 요청=${replay.status}`);
        else rec("B-FE-LOGOUT-FAMILY FE 로그아웃 뒤 옛 refresh 쿠키로 refresh 요청이 거부됨(서버 Family 폐기)(실행기 탐침, FE 경로 아님)", ctl.status === 200 && [400, 401, 403].includes(replay.status) ? "PASS" : "FAIL", `대조(로그아웃 전 같은 탐침)=${ctl.status} 옛 쿠키 재사용(FE 로그아웃 뒤)=${replay.status} 되돌린 쿠키 수=${beforeLogout.length} 이름=${refreshCookieNames.join(",")} __Secure-devai_refresh 포함=true`);
      }
    } catch (e) {
      rec("B-FE-EXC FE 클라이언트 경로 실행 중 예외(모듈 import 실패 포함)", "FAIL", String(e).split("\n")[0].slice(0, 200));
    } finally { page.off("response", onResp); page.off("requestfailed", onFail); }
  }

  // ---- 12차 추가 시나리오(extra-scenarios.mjs): B-PQ-3, B-REVOKE-RACE, B-REPLAY, B-ENUM, B-RATE ----
  await runExtra({ F, rec, ok, browser, APP, OAUTH, newUser, registerVerified, obtainCode, exch, refresh, rpc, scanTokens, newTokenOwners, jwtSub, callbackUrls,
    countModel: async (m) => (await ddb.send(new ScanCommand({ TableName: TABLE }))).Items.filter((i) => (i.model?.S ?? i.pk.S.split("#")[0]) === m).length,
    replayCallback: async (url) => { // 같은 브라우저(쿠키 유지)로 콜백을 다시 요청하고 종착을 읽는다
      captured = null; trace = [];
      await page.goto("about:blank").catch(() => {}); await page.waitForTimeout(500);
      await page.goto(url, { waitUntil: "load" }).catch(() => {}); await page.waitForTimeout(2500);
      const term = captured ? new URL(captured) : null;
      const text = term ? "" : (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 80);
      return { code: term?.searchParams.get("code") ?? null, error: term?.searchParams.get("error") ?? null, sawClaude: !!term, text, statuses: trace.filter((t) => t.includes(" oauth/")).map((t) => Number(t.split(" ").pop())).filter(Number.isFinite) };
    } });

  // ---- B-LOCK: 인증 코드 시도 상한 뒤 15분 임시 제한(인증 API 998210e). 본문은 lock-block.mjs(단독 실행은 lock-e2e.mjs) ----
  await runLock({ F, rec, ok, peek, counts, newUser, blocked });
  await runLoginLock({ F, rec, ok, peek, newUser, blocked });
} catch (e) {
  console.log(`FAIL     B-EXC 예외 | ${String(e).split("\n")[0].slice(0, 200)}`);
  rows.push({ id: "B-EXC", status: "FAIL" });
} finally {
  rec("B-X claude.ai 외부 접속 차단 확인(안전장치 확인 항목, 기능 시험이 아님. 응답 받은 요청 0이어야 함)", claudeResponses === 0 ? "PASS" : "FAIL", `이름 해석 차단 + route abort. 응답 받은 claude.ai 요청=${claudeResponses}건, 시도한 경로=${claudeSeen.join(",") || "-"}`);
  const c = {}; for (const r of rows) c[r.status] = (c[r.status] ?? 0) + 1;
  // 보조 점검(독립 판정이 아니다): 같은 rows 배열을 두 번 세는 것이라 항상 같아야 한다. 집계 코드가 바뀌어 어긋나는 회귀만 잡는다.
  if ((c.PASS ?? 0) !== rows.filter((r) => r.status === "PASS").length) throw new Error("집계 오류: PASS 수가 명시적 PASS 행 수와 다르다");
  // FAIL이 하나라도 있으면 프로세스 종료 코드를 1로 한다(CI·스크립트가 exit 0을 성공으로 오해하지 않게).
  if ((c.FAIL ?? 0) >= 1) process.exitCode = 1;
  const sum = JSON.stringify(c);
  logLines.push(sum);
  try {
    const head = `# 브라우저 전체 실행 로그 요약 (RPL-547, ${process.env.LOCAL_E2E_ROUND ? process.env.LOCAL_E2E_ROUND + "차, " : ""}하네스 HEAD ${harnessHead()} 작업 트리 ${harnessDirty()}, ${new Date().toISOString()})\n비밀값(토큰·코드·쿠키·동의토큰)은 넣지 않았다. URL의 code·nonce는 가렸다. 재동의 URL 설정: ${RECONSENT_CONFIGURED ? process.env.LOCAL_RECONSENT_URL : "(미설정)"}\nIdentity 기동 방식: ${identityMode()} (lambda=우회 없음, bypass=D-6 우회 경로)\n\n`;
    const outDir = process.env.LOCAL_E2E_RUN_DIR; // 실행 로그는 RUN_DIR에만 쓴다(커밋된 RUN-LOG.md를 덮어쓰지 않는다)
    if (outDir) fs.writeFileSync(path.join(outDir, "RUN-LOG.md"), head + "```\n" + logLines.join("\n") + "\n```\n");
  } catch (e) { console.log(`INFO     B-LOG RUN-LOG.md 기록 실패: ${String(e).slice(0, 80)}`); }
  console.log(JSON.stringify(c));
  await browser.close();
}
