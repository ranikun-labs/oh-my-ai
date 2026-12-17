#!/usr/bin/env node
// L-BROWSER-FULL: 브라우저 수준 정상 흐름 전체 + 실패 시나리오 (RPL-547 4차). 실제 Chromium, 실제 HTTP, 실제 DynamoDB Local.
// 응답 가로채기·모의 없음. 예외: claude.ai(실제 외부 클라이언트) 도착 요청은 외부로 보내지 않고 abort하며 URL만 읽는다(DEV E2E 항목).
// 가입·인증 코드 제출은 브라우저 fetch(FE 출처, 실제 CORS 경로)로 한다. 로그인·동의는 FE 화면을 실제로 조작한다.
// 토큰·코드·쿠키·동의토큰 값은 출력하지 않는다. 사용: LOCAL_E2E_RUN_DIR=<run> node browser-full-e2e.mjs
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import * as F from "./lib-flow.mjs";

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
/** 비밀값을 지운 URL(code, nonce, 토큰류 쿼리 값은 가린다). */
const safeUrl = (raw) => { try { const u = new URL(raw); for (const k of ["code", "nonce", "token", "access_token", "refresh_token"]) if (u.searchParams.has(k)) u.searchParams.set(k, "<가림>"); return u.toString(); } catch { return String(raw).slice(0, 120); } };
const { DynamoDBClient, ScanCommand, UpdateItemCommand } = serverRequire("@aws-sdk/client-dynamodb");
const ddb = new DynamoDBClient({ endpoint: "http://127.0.0.1:18000", region: "us-east-1", credentials: { accessKeyId: "x", secretAccessKey: "x" } });
const TABLE = "local-platform-oauth-state";

const rows = [];
const rec = (id, status, note) => { rows.push({ id, status }); const line = `${status.padEnd(8)} ${id} | ${note ?? ""}`; logLines.push(line); console.log(line); };
const ok = (id, cond, note) => rec(id, cond ? "PASS" : "FAIL", note);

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
page.on("response", (r) => { if (new URL(r.url()).origin === "https://claude.ai") claudeResponses++; });
page.on("response", (r) => { const loc = r.headers()["location"]; if (loc && loc.startsWith("https://claude.ai/")) cap(loc); const u = new URL(r.url()); if (/^(api|oauth|mcp)\.devai/.test(u.host)) trace.push(`${r.request().method()} ${u.host.split(".")[0]}${u.pathname} ${r.status()}`); });

const peek = async (email) => { const r = await F.shim(`/__local-e2e/mailbox?email=${encodeURIComponent(email)}`); try { return JSON.parse(r.text).code ?? null; } catch { return null; } };
// 직전 탐색(차단된 claude.ai 등)의 중단 이벤트와 겹치면 이동이 실패할 수 있어 최대 3번 다시 시도한다(하네스 안정화).
async function gotoApp() { for (let i = 0; i < 3; i++) { try { await page.goto("about:blank").catch(() => {}); await page.waitForTimeout(800); await page.goto(`${APP}/`, { waitUntil: "load" }); return; } catch (e) { if (i === 2) throw e; await page.waitForTimeout(1000); } } }
const post = async (p, body) => { if (new URL(page.url()).origin !== APP) await gotoApp(); return post0(p, body); };
const post0 = (p, body) => page.evaluate(async ({ url, body }) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, credentials: "include", body: JSON.stringify(body) });
  return { status: r.status };
}, { url: `${API}/api/v1/auth/dev-ai${p}`, body });

/** 브라우저로 /authorize를 시작해 FE 화면(로그인, 동의)을 필요한 만큼 조작하고, claude.ai 도착 요청의 쿼리를 돌려준다. */
let consentMentions = [];
async function authorizeInBrowser(user, { scope = "mcp:read", state = "s", pk = F.pkce(), resource = F.RESOURCE, reconsent = true, peekIds = [] } = {}) {
  consentMentions = [];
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
    } else await page.waitForTimeout(700);
    if (i === 13 && !captured) steps.push(`stuck@${u.host}${u.pathname}`);
  }
  const fu = new URL(page.url()); let res = { steps, consentMentions: [...consentMentions], trace: [...trace], pk, finalUrl: `${fu.host}${fu.pathname}`, reqs: [...reqLog], terminal: captured ? safeUrl(captured) : null, reconsentRedirect: !!(captured && RECONSENT_CONFIGURED && captured.startsWith(process.env.LOCAL_RECONSENT_URL)) };
  if (captured && !res.reconsentRedirect) { const c = new URL(captured); res = { ...res, code: c.searchParams.get("code"), error: c.searchParams.get("error"), errorDescription: c.searchParams.get("error_description"), stateBack: c.searchParams.get("state") }; }
  return res;
}

const newUser = () => { const s = randomBytes(4).toString("hex"); return { loginId: `bf-${s}`, email: `bf-${s}@example.test`, password: `Pw-${randomBytes(9).toString("base64url")}!` }; };
async function registerVerified(u, { keepCookies = false } = {}) {
  if (!keepCookies) await context.clearCookies(); // 새 사용자마다 쿠키를 비운다. 이전 사용자의 OAuth·Identity 세션이 남으면 코드가 이전 계정으로 발급된다(진단으로 확인된 하네스 결함).
  await gotoApp();
  const s = await post("/signup", u);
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
const blocked = (ids, why) => ids.forEach((id) => rec(id, "BLOCKED", why));
const jwtSub = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString()).sub;
const newTokenOwners = async (before) => (await scanTokens()).filter((i) => !before.has(i.pk.S)).map((i) => i.accountId?.S);
/** 새 사용자 흐름에서 발급된 토큰의 계정이 그 사용자의 Dev AI JWT sub와 같은지 단언한다(계정 혼동 방지). fn은 /token 교환 등 토큰을 만드는 동작이다. */
async function withOwnerCheck(label, user, fn) {
  const before = new Set((await scanTokens()).map((i) => i.pk.S));
  const res = await fn();
  const sub = jwtSub((await F.login(user)).access);
  const owners = await newTokenOwners(before);
  rec(`B-OWNER ${label} 발급 토큰의 계정이 로그인 사용자의 sub와 같음`, owners.length > 0 && owners.every((o) => o === sub) ? "PASS" : "FAIL", `새 토큰 항목=${owners.length} 일치=${owners.filter((o) => o === sub).length}`);
  return res;
}

try {
  // ---- 가입, 중복, 인증 ----
  const A = newUser();
  const { s, v } = await registerVerified(A);
  ok("B-N1 가입 + 이메일 인증(하네스 우편함 진단 경로로 코드 조회)", [200, 201, 202].includes(s.status) && v.status === 200, `signup=${s.status} verify=${v.status}`);
  const dup = await post("/signup", A);
  ok("B-F1 중복 가입 거부", dup.status === 409 || dup.status === 400, `status=${dup.status}`);

  // ---- 첫 흐름: access_denied 기대, 같은 브라우저 새 /authorize 1회 → 코드 (계약 해석 근거, 검수 판정 대기) ----
  const first = await authorizeInBrowser(A, { state: "first" });
  const api200 = ["session/login", "consent/token", "consent/confirm"].every((p) => first.trace.some((t) => t.startsWith("POST api/") && t.includes(p) && t.endsWith(" 200")));
  rec("B-N2 FE 로그인 화면 입력 + 동의 화면 허용 클릭 + 세 API(login, consent/token, consent/confirm) 200", first.steps.includes("login") && first.steps.includes("consent") && api200 ? "PASS" : "FAIL", `steps=${first.steps.join(",")} api=${first.trace.filter((t) => /consent|login/.test(t)).join(" | ")}`);
  // 첫 흐름 (i): 로그인 직후 같은 uid 재개. 브라우저 요청 URL 체인(= 서버 Location의 해석값)을 그대로 기록한다.
  const chain = first.reqs.filter((r) => r.nav || r.url.startsWith("https://claude.ai") || (RECONSENT_CONFIGURED && r.url.startsWith(process.env.LOCAL_RECONSENT_URL))).map((r) => `${r.m} ${r.url.replace("https://", "")}`);
  logLines.push(`  [원문 체인 (i)] ${chain.join(" -> ")}`);
  const obs1 = `terminal=${first.terminal ?? "-"} error=${first.error ?? "-"} desc=${first.errorDescription ?? "-"} state=${first.stateBack ?? "-"} oauth=${first.trace.filter((t) => t.includes(" oauth/")).map((t) => t.split(" ").pop()).join(">")}`;
  if (!RECONSENT_CONFIGURED) rec("B-N5b-1i 첫 흐름 (i) 재동의 URL 미설정 구성(관측)", "INFO", obs1);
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
    blocked(["B-N6 /token", "B-N7 MCP tools/list·tools/call", "B-N8 OAuth refresh", "B-N8b Identity refresh", "B-N9 로그아웃·회수 뒤 거부", "B-F2 refresh 재사용 Family 폐기", "B-F3 회수 경쟁", "B-F4 만료 토큰 거부"], "코드 발급 불가");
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
    if (!third.code) { blocked(["B-N8b Identity refresh", "B-N9 로그아웃·회수 뒤 거부"], "추가 코드 발급 불가"); }
    else {
      const t3 = await exch(third.code, third.pk);
      const idr = await post("/session/refresh", {});
      ok("B-N8b Identity refresh(브라우저 쿠키)", idr.status === 200, `status=${idr.status}`);
      const before = await F.mcpCall(t3.json?.access_token, rpc(5, "tools/list"));
      const lo = await post("/session/logout", {});
      ok("B-N9a 로그아웃 200", lo.status === 200 || lo.status === 204, `status=${lo.status}`);
      const idr2 = await post("/session/refresh", {});
      ok("B-N9b 로그아웃 뒤 Identity refresh 거부", idr2.status === 401 || idr2.status === 403, `status=${idr2.status}`);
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
    const ec = await obtainCode(E);
    if (ec.code) {
      const ec2 = await obtainCode(E);
      const bad = ec2.code ? await exch(ec2.code, ec2.pk, { resource: "https://mcp.devai.ranikunlabs.com/other" }) : { status: 0, json: {} };
      const okTok = await withOwnerCheck("E", E, () => exch(ec.code, ec.pk));
      const pre5 = await F.mcpCall(okTok.json?.access_token, rpc(10, "tools/list"));
      const reuseCode = await exch(ec.code, ec.pk);
      const post5 = await F.mcpCall(okTok.json?.access_token, rpc(11, "tools/list"));
      rec("B-F5 인증 코드 재사용 거부", reuseCode.status === 400 ? "PASS" : "FAIL", `status=${reuseCode.status} err=${reuseCode.json?.error ?? "-"}`);
      rec("B-F5b 코드 재사용 탐지 뒤 먼저 발급된 토큰 회수(관측)", post5.status === 401 && pre5.status === 200 ? "PASS" : "INFO", `재사용 전=${pre5.status} 후=${post5.status}`);
      rec("B-F7 resource 불일치 /token 거부", bad.status >= 400 && bad.status < 500 ? "PASS" : "FAIL", `status=${bad.status} err=${bad.json?.error ?? "-"}`);
    }
  }

  // ---- B-ACCT-SWITCH: 같은 브라우저에서 계정을 바꾼 뒤 연결(공용 기기). 기존 흐름 끝에 두어 다른 항목에 영향을 주지 않는다. ----
  // 순서: X 연결 -> Dev AI 로그아웃 -> Y 가입·인증(쿠키 유지) -> 쿠키를 지우지 않고 /authorize.
  // 판정: Y로 발급되거나 다시 로그인을 요구하면 PASS. X로 발급되면 FAIL(계정 혼동, OAuth 검수자의 계약 판단이 오면 라벨 확정).
  {
    const X = newUser(); await registerVerified(X);
    const xc = await obtainCode(X);
    if (!xc.code) rec("B-ACCT-SWITCH 사전 단계(X 연결)", "BLOCKED", "X의 코드 발급 불가");
    else {
      const lo = await post("/session/logout", {});
      const Y = newUser();
      await registerVerified(Y, { keepCookies: true });
      const known = new Set((await scanTokens()).map((i) => i.pk.S));
      const peekIds = [X.loginId, Y.loginId];
      let sw = await authorizeInBrowser(Y, { state: "sw1", peekIds });
      if (!sw.code) { const sw2 = await authorizeInBrowser(Y, { state: "sw2", reconsent: false, peekIds }); sw = { ...sw2, steps: [...new Set([...sw.steps, ...sw2.steps])], consentMentions: [...new Set([...sw.consentMentions, ...sw2.consentMentions])] }; }
      const loginRequired = sw.steps.includes("login");
      const mention = (id) => sw.consentMentions.includes(id);
      let owner = "코드 없음";
      if (sw.code) {
        const tk = await exch(sw.code, sw.pk);
        const subX = jwtSub((await F.login(X)).access), subY = jwtSub((await F.login(Y)).access);
        const owners = (await newTokenOwners(known));
        owner = owners.length === 0 ? "토큰 항목 없음" : owners.every((o) => o === subY) ? "Y(새 로그인 계정)" : owners.every((o) => o === subX) ? "X(이전 계정)" : "혼합";
        void tk;
      }
      const note = `로그아웃=${lo.status} 로그인 요구=${loginRequired} steps=${sw.steps.join(",") || "-"} 코드 발급 대상=${owner} 동의 화면에 표시된 계정: X=${mention(X.loginId)} Y=${mention(Y.loginId)}(동의 화면을 거치지 않았으면 둘 다 false)`;
      if (owner.startsWith("X")) rec("B-ACCT-SWITCH 계정 전환 뒤 연결: 이전 계정으로 코드 발급(계정 혼동, 계약 판단 대기)", "FAIL", note);
      else if (owner.startsWith("Y") || loginRequired) rec("B-ACCT-SWITCH 계정 전환 뒤 연결: 새 계정으로 발급되거나 로그인을 다시 요구", "PASS", note);
      else rec("B-ACCT-SWITCH 계정 전환 뒤 연결(관측)", "INFO", note);
    }
  }
} catch (e) {
  console.log(`FAIL     B-EXC 예외 | ${String(e).split("\n")[0].slice(0, 200)}`);
  rows.push({ id: "B-EXC", status: "FAIL" });
} finally {
  rec("B-X claude.ai 외부 접속 차단 확인(안전장치 확인 항목, 기능 시험이 아님. 응답 받은 요청 0이어야 함)", claudeResponses === 0 ? "PASS" : "FAIL", `이름 해석 차단 + route abort. 응답 받은 claude.ai 요청=${claudeResponses}건, 시도한 경로=${claudeSeen.join(",") || "-"}`);
  const c = {}; for (const r of rows) c[r.status] = (c[r.status] ?? 0) + 1;
  const sum = JSON.stringify(c);
  logLines.push(sum);
  try {
    const head = `# 브라우저 전체 실행 로그 요약 (RPL-547, ${new Date().toISOString()})\n비밀값(토큰·코드·쿠키·동의토큰)은 넣지 않았다. URL의 code·nonce는 가렸다. 재동의 URL 설정: ${RECONSENT_CONFIGURED ? process.env.LOCAL_RECONSENT_URL : "(미설정)"}\n\n`;
    const outDir = process.env.LOCAL_E2E_RUN_DIR; // 실행 로그는 RUN_DIR에만 쓴다(커밋된 RUN-LOG.md를 덮어쓰지 않는다)
    if (outDir) fs.writeFileSync(path.join(outDir, "RUN-LOG.md"), head + "```\n" + logLines.join("\n") + "\n```\n");
  } catch (e) { console.log(`INFO     B-LOG RUN-LOG.md 기록 실패: ${String(e).slice(0, 80)}`); }
  console.log(JSON.stringify(c));
  await browser.close();
}
