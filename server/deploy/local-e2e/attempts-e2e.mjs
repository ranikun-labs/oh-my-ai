#!/usr/bin/env node
// L-ATTEMPT: 인증 코드 시도 상한·재발급 누적·코드 만료·재발송 쿨다운 (RPL-547 LOCAL E2E). 실제 HTTP, 실제 DynamoDB Local.
// Identity를 짧은 값으로 띄워야 한다: MAX_ATTEMPTS=3 RESEND_COOLDOWN_SECONDS=1 CODE_TTL_SECONDS=6 (run-identity.sh 환경변수. 쿨다운 0은 기동 실패).
// 코드·비밀번호는 출력하지 않는다. 사용: LOCAL_E2E_RUN_DIR=<run> MAX_ATTEMPTS=3 CODE_TTL_SECONDS=6 node attempts-e2e.mjs
import https from "node:https";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

const CA = fs.readFileSync(path.join(process.env.LOCAL_E2E_RUN_DIR ?? "", "gateway-cert.pem"));
const API = "api.devai.ranikunlabs.com";
const ORIGIN = process.env.LOCAL_FE_ORIGIN ?? "https://devai.ranikunlabs.com";
const MAX = Number(process.env.MAX_ATTEMPTS ?? 3);
const TTL = Number(process.env.CODE_TTL_SECONDS ?? 6);
const COOL = Number(process.env.RESEND_COOLDOWN_SECONDS ?? 1);
const BASE = "/api/v1/auth/dev-ai";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const post = (p, body) => new Promise((resolve, reject) => {
  const payload = JSON.stringify(body);
  const req = https.request({ host: "127.0.0.1", port: 443, servername: API, ca: CA, method: "POST", path: `${BASE}${p}`,
    headers: { host: API, origin: ORIGIN, "content-type": "application/json", "content-length": Buffer.byteLength(payload) } }, (res) => {
    const c = []; res.on("data", (d) => c.push(d));
    res.on("end", () => { let json; try { json = JSON.parse(Buffer.concat(c).toString()); } catch { /* 본문 없음 */ } resolve({ status: res.statusCode, json }); });
  });
  req.on("error", reject); req.write(payload); req.end();
});
const peek = (email) => new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: 18081, path: `/__local-e2e/mailbox?email=${encodeURIComponent(email)}` }, (res) => {
  const c = []; res.on("data", (d) => c.push(d)); res.on("end", () => resolve(res.statusCode === 200 ? JSON.parse(Buffer.concat(c).toString()).code : null));
}).on("error", reject));

let failed = false;
const check = (id, title, ok, obs) => { if (!ok) failed = true; console.log(`${ok ? "PASS" : "FAIL"} ${id} ${title} | ${obs}`); };
const wrongOf = (code) => (code === "000000" ? "111111" : "000000");
async function newUser() {
  const s = randomBytes(4).toString("hex");
  const u = { loginId: `at-${s}`, email: `at-${s}@example.test`, password: `Pw-${randomBytes(9).toString("base64url")}!` };
  const r = await post("/signup", u);
  if (r.status !== 201) throw new Error(`signup ${r.status}`);
  return u;
}

// T1: 동시 오답 -> 상한에서 멈추는가
let u = await newUser();
await post("/email-verification/request", { loginId: u.loginId });
let code1 = await peek(u.email);
const wrong = wrongOf(code1);
const burst = await Promise.all(Array.from({ length: MAX * 3 }, () => post("/email-verification/confirm", { loginId: u.loginId, code: wrong })));
check("T1a", `동시 오답 ${MAX * 3}회 모두 거부`, burst.every((x) => x.status === 400), `statuses=${[...new Set(burst.map((x) => x.status))].join(",")}`);
let r = await post("/email-verification/confirm", { loginId: u.loginId, code: code1 });
check("T1b", `상한(${MAX}회) 초과 뒤에는 올바른 코드도 거부`, r.status === 400, `status=${r.status}`);

// T2: 재발급 뒤에도 누적되는가 (쿨다운 경과 후 새 코드 요청)
await sleep(COOL * 1000 + 300);
r = await post("/email-verification/request", { loginId: u.loginId });
const code2 = await peek(u.email);
// 어느 쪽이 계약인지는 계약 확인이 필요하다 -> 관측만 기록한다(PASS/FAIL로 세지 않는다).
console.log(`INFO T2a 상한 소진 뒤 쿨다운 경과 재요청: status=${r.status} 새 코드 발급=${code2 !== code1}`);
r = await post("/email-verification/confirm", { loginId: u.loginId, code: code2 });
console.log(`INFO T2b 그 뒤 올바른 코드 확인: status=${r.status} (${r.status === 200 ? "통과" : "거부: 상한 소진 상태가 재요청으로 풀리지 않음"})`);
// 만료 뒤에는 풀리는가(잠금 영구 여부)
await sleep((TTL + 1.5) * 1000);
await post("/email-verification/request", { loginId: u.loginId });
const code2c = await peek(u.email);
r = await post("/email-verification/confirm", { loginId: u.loginId, code: code2c });
console.log(`INFO T2c 코드 만료 시간 경과 뒤 재요청·확인: 새 코드 발급=${code2c !== code1} confirm status=${r.status} (${r.status === 200 ? "만료 뒤 새 코드로 복구됨" : "복구 안 됨(영구 잠금 가능성, 계약 확인 필요)"})`);

// T3: 쿨다운 안의 즉시 재요청은 새 코드를 만들지 않는다
u = await newUser();
await post("/email-verification/request", { loginId: u.loginId });
const c3a = await peek(u.email);
r = await post("/email-verification/request", { loginId: u.loginId });
const c3b = await peek(u.email);
check("T3a", "쿨다운 안 재요청도 같은 응답(202)이고 코드는 바뀌지 않음", r.status === 202 && c3a === c3b, `status=${r.status} codeUnchanged=${c3a === c3b}`);
await sleep(COOL * 1000 + 300);
await post("/email-verification/request", { loginId: u.loginId });
const c3c = await peek(u.email);
check("T3b", "쿨다운 경과 뒤에는 새 코드", c3c !== c3a, `codeChanged=${c3c !== c3a}`);

// T4: 코드 만료
u = await newUser();
await post("/email-verification/request", { loginId: u.loginId });
const c4 = await peek(u.email);
await sleep((TTL + 1.5) * 1000);
r = await post("/email-verification/confirm", { loginId: u.loginId, code: c4 });
check("T4a", `코드 만료(${TTL}초) 뒤 올바른 코드도 거부`, r.status === 400, `status=${r.status}`);
// 대조군: 만료 전에는 같은 경로로 인증된다
u = await newUser();
await post("/email-verification/request", { loginId: u.loginId });
r = await post("/email-verification/confirm", { loginId: u.loginId, code: await peek(u.email) });
check("T4b", "대조군: 만료 전 올바른 코드는 통과", r.status === 200, `status=${r.status}`);

process.exit(failed ? 1 : 0);
