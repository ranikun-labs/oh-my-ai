// 공용 HTTP 도우미 (RPL-547 LOCAL E2E). 게이트웨이(127.0.0.1:443)에 호스트 이름·SNI를 지정해 직접 접속하고 호스트별 쿠키 저장소를 쓴다.
// 토큰·쿠키 값·코드는 출력하지 않는다. 호출자는 상태 코드와 속성 이름만 기록한다.
import https from "node:https";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

const CA = fs.readFileSync(path.join(process.env.LOCAL_E2E_RUN_DIR ?? "", "gateway-cert.pem"));
export const HOST = { api: "api.devai.ranikunlabs.com", oauth: "oauth.devai.ranikunlabs.com", mcp: "mcp.devai.ranikunlabs.com" };
export const FE_ORIGIN = process.env.LOCAL_FE_ORIGIN ?? "https://devai.ranikunlabs.com";
export const CLIENT_ID = process.env.LOCAL_TEST_CLIENT_ID ?? "local-e2e-test-client";
export const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
export const RESOURCE = "https://mcp.devai.ranikunlabs.com/mcp";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Jar {
  #c = new Map();
  absorb(setCookie = []) {
    for (const line of [].concat(setCookie)) {
      const [pair, ...attrs] = line.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i).trim(); const value = pair.slice(i + 1).trim();
      const maxAge = attrs.map((a) => a.trim()).find((a) => /^max-age=/i.test(a));
      const expires = attrs.map((a) => a.trim()).find((a) => /^expires=/i.test(a));
      const gone = value === "" || (maxAge && Number(maxAge.split("=")[1]) <= 0) || (expires && new Date(expires.split("=").slice(1).join("=")).getTime() < Date.now());
      const pathAttr = (attrs.map((a) => a.trim()).find((a) => /^path=/i.test(a)) ?? "path=/").split("=")[1];
      const key = `${name}|${pathAttr}`;
      if (gone) this.#c.delete(key); else this.#c.set(key, { name, value, path: pathAttr });
    }
  }
  header(reqPath) {
    // ignorePath=true는 대조 실험 전용이다(쿠키 Path 규칙을 무시하고 모든 쿠키를 보낸다). 실제 브라우저는 Path를 지킨다.
    const parts = [...this.#c.values()].filter((c) => this.ignorePath || reqPath.startsWith(c.path)).map((c) => `${c.name}=${c.value}`);
    return parts.length ? parts.join("; ") : undefined;
  }
  names() { return [...this.#c.values()].map((c) => c.name); }
}

export function req(host, method, urlPath, { headers = {}, body, jar, json } = {}) {
  return new Promise((resolve, reject) => {
    let payload = body;
    const h = { host, ...headers };
    if (json !== undefined) { payload = JSON.stringify(json); h["content-type"] = "application/json"; }
    if (payload !== undefined) h["content-length"] = Buffer.byteLength(payload);
    const cookie = jar?.header(urlPath.split("?")[0]);
    if (cookie) h.cookie = cookie;
    const r = https.request({ host: "127.0.0.1", port: 443, servername: host, ca: CA, method, path: urlPath, headers: h }, (res) => {
      const c = []; res.on("data", (d) => c.push(d));
      res.on("end", () => {
        const text = Buffer.concat(c).toString("utf8");
        let j; try { j = JSON.parse(text); } catch { /* 본문이 JSON이 아님 */ }
        const setCookie = [].concat(res.headers["set-cookie"] ?? []);
        jar?.absorb(setCookie);
        resolve({ status: res.statusCode, headers: res.headers, text, json: j, setCookie, location: res.headers.location });
      });
    });
    r.on("error", reject);
    if (payload !== undefined) r.write(payload);
    r.end();
  });
}

export function shim(urlPath) {
  return new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: 18081, path: urlPath }, (res) => {
    const c = []; res.on("data", (d) => c.push(d)); res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(c).toString() }));
  }).on("error", reject));
}

export const b64u = (b) => Buffer.from(b).toString("base64url");
export function pkce() {
  const verifier = b64u(randomBytes(32));
  return { verifier, challenge: b64u(createHash("sha256").update(verifier).digest()) };
}

const A = "/api/v1/auth/dev-ai";
const apiJson = (p, json, extra = {}) => req(HOST.api, "POST", `${A}${p}`, { json, headers: { origin: FE_ORIGIN, ...(extra.headers ?? {}) }, jar: extra.jar });
/** 인증 API POST(쿠키 없음, FE Origin 헤더). 브라우저 상태를 건드리지 않는 서버 상태 확인용 호출이다. 전체 응답을 돌려준다(본문에 토큰이 있을 수 있어 호출자가 출력하지 않는다). */
export const apiPost = (p, json) => apiJson(p, json);

/** 가입 → 코드 확인 → 로그인. 실제 API만 쓴다. */
export async function newVerifiedUser() {
  const s = randomBytes(4).toString("hex");
  const u = { loginId: `ff-${s}`, email: `ff-${s}@example.test`, password: `Pw-${randomBytes(9).toString("base64url")}!` };
  const su = await apiJson("/signup", u);
  if (su.status !== 201) throw new Error(`signup ${su.status}`);
  await apiJson("/email-verification/request", { loginId: u.loginId });
  const code = JSON.parse((await shim(`/__local-e2e/mailbox?email=${encodeURIComponent(u.email)}`)).text).code;
  const cf = await apiJson("/email-verification/confirm", { loginId: u.loginId, code });
  if (cf.status !== 200) throw new Error(`confirm ${cf.status}`);
  return u;
}
export async function login(u) {
  const jar = new Jar();
  const r = await apiJson("/session/login", { loginId: u.loginId, password: u.password }, { jar });
  if (r.status !== 200) throw new Error(`login ${r.status}`);
  return { access: r.json.accessToken, jar };
}

/** OAuth 시작: authorize → interaction → 로그인 주소 302. jar는 OAuth 호스트 쿠키(바인딩·interaction)를 갖는다. */
export async function startAuthorization({ scope = "mcp:read", state = "s", pk = pkce() } = {}) {
  const jar = new Jar();
  const q = new URLSearchParams({ client_id: CLIENT_ID, response_type: "code", redirect_uri: REDIRECT_URI, scope, resource: RESOURCE,
    code_challenge: pk.challenge, code_challenge_method: "S256", state });
  const a = await req(HOST.oauth, "GET", `/authorize?${q}`, { jar });
  if (a.status !== 303) throw new Error(`authorize ${a.status}`);
  const i = await req(HOST.oauth, "GET", a.location, { jar });
  if (i.status !== 302) throw new Error(`interaction ${i.status}`);
  const p = new URL(i.location).searchParams;
  return { jar, pk, uid: p.get("interactionUid"), bindingHash: p.get("bindingHash"), scope: p.get("scope"), clientId: p.get("clientId") };
}

export const consentToken = (access, { clientId, interactionUid, scope }, o = {}) =>
  req(HOST.api, "POST", `${A}/consent/token`, { json: { clientId, interactionUid, scope }, headers: { origin: o.origin ?? FE_ORIGIN, ...(access ? { authorization: `Bearer ${access}` } : {}) } });
export const consentConfirm = (access, body, o = {}) =>
  req(HOST.api, "POST", `${A}/consent/confirm`, { json: body, headers: { origin: o.origin ?? FE_ORIGIN, ...(access ? { authorization: `Bearer ${access}` } : {}) } });

/** 콜백부터 인가 코드까지 따라간다. 비-OAuth 호스트나 claude.ai로 가면 멈춘다. hops에는 상태와 위치(경로)만 담는다. */
export async function followToCode(jar, firstPath, { firstHopIgnorePath = false } = {}) {
  const hops = []; let path_ = firstPath;
  for (let n = 0; n < 8; n++) {
    // firstHopIgnorePath: 대조 실험. 첫 요청(콜백)에만 쿠키 Path 규칙을 무시한다(결함 D-8을 우회해 그 뒤 구간을 보려는 용도). 이후 요청은 브라우저 규칙을 지킨다.
    jar.ignorePath = firstHopIgnorePath && n === 0;
    const r = await req(HOST.oauth, "GET", path_, { jar });
    jar.ignorePath = false;
    hops.push({ status: r.status, to: r.location ? r.location.replace(/\?.*/, "?…").slice(0, 80) : undefined });
    if (r.status >= 300 && r.status < 400 && r.location) {
      if (r.location.startsWith(REDIRECT_URI)) {
        const u = new URL(r.location);
        return { code: u.searchParams.get("code"), state: u.searchParams.get("state"), error: u.searchParams.get("error"), errorDescription: u.searchParams.get("error_description"), hops };
      }
      path_ = r.location.startsWith("http") ? new URL(r.location).pathname + new URL(r.location).search : r.location;
      continue;
    }
    return { final: { status: r.status, bodyHead: r.text.replace(/\s+/g, " ").slice(0, 160) }, hops };
  }
  return { hops };
}

export const tokenReq = (form) => req(HOST.oauth, "POST", "/token", { body: new URLSearchParams(form).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } });
export const mcpCall = (accessToken, rpc) => req(HOST.mcp, "POST", "/mcp", { json: rpc, headers: { accept: "application/json, text/event-stream", ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) } });
