#!/usr/bin/env node
// 공식 앱 문서 대조 (RPL-605). Claude와 ChatGPT가 공개한 문서가 서버에 고정한 값(server/oauth/official-clients.mjs)과 맞는지 본다.
// 읽기 전용이다. 고정한 두 주소만 GET하고 비밀값·AWS·쿠키를 쓰지 않는다. 배포 전 검사와 주기 실행에 같은 명령을 쓴다.
//
// 사용법: node server/deploy/scripts/official-client-check.mjs   (인자 없음. 프록시 환경이면 NODE_USE_ENV_PROXY=1)
// 종료 코드: 0 = 둘 다 일치, 10 = 하나라도 고정값과 다름, 20 = 다른 것은 없지만 가져오지 못한 문서가 있음.
//   그 밖의 코드(1 등)는 검사 자체의 오류다. 0이 아니면 스위치를 켜지 않는다.
// 문서 내용은 출력하지 않는다. 앱 이름과 사유 코드만 쓴다.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { OFFICIAL_CLIENTS } from "../../oauth/official-clients.mjs";

export const EXIT = Object.freeze({ match: 0, differs: 10, unavailable: 20 });
export const TIMEOUT_MS = 5000; // 연결부터 본문 끝까지
export const MAX_BYTES = 5 * 1024;

const unavailable = (reason) => ({ status: "unavailable", reason });
const differs = (reason) => ({ status: "differs", reason });

/** 문서 한 개를 고정값과 비교한다. 다르면 사유 코드, 같으면 null이다. */
export function compareDocument(doc, client) {
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return "not_an_object";
  if (doc.client_id !== client.clientId) return "client_id_changed";
  if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.includes(client.redirectUri)) return "redirect_uri_missing";
  const methods = [doc.token_endpoint_auth_method, ...(Array.isArray(doc.token_endpoint_auth_methods_supported) ? doc.token_endpoint_auth_methods_supported : [])];
  return methods.includes("none") ? null : "none_not_supported";
}

async function readLimited(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) return null; // 반복을 끝내면 스트림도 닫힌다
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function checkClient(client, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (!client.clientId.startsWith("https://")) return unavailable("not_https");
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetchImpl(client.clientId, { method: "GET", redirect: "manual", credentials: "omit", headers: { accept: "application/json" }, signal });
    if (res.status >= 300 && res.status < 400) return unavailable("redirected"); // 따라가지 않는다
    if (res.status !== 200) return unavailable("http_status");
    const text = await readLimited(res);
    if (text === null) return unavailable("too_large");
    let doc;
    try { doc = JSON.parse(text); } catch { return unavailable("not_json"); }
    const reason = compareDocument(doc, client);
    return reason === null ? { status: "match" } : differs(reason);
  } catch {
    return unavailable(signal.aborted ? "timeout" : "network");
  }
}

/** 두 문서를 함께 본다. 다름이 가져오지 못함보다 먼저다(고칠 일이 확실한 쪽을 알린다). */
export async function runCheck({ clients = OFFICIAL_CLIENTS, log = console.log, ...options } = {}) {
  const results = await Promise.all(clients.map(async (c) => ({ app: c.app, ...(await checkClient(c, options)) })));
  for (const r of results) log(JSON.stringify({ event: "official_client_check", ...r }));
  if (results.some((r) => r.status === "differs")) return EXIT.differs;
  return results.every((r) => r.status === "match") ? EXIT.match : EXIT.unavailable;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await runCheck();
