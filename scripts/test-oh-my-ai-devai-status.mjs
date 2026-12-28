#!/usr/bin/env node
// ohmyai devai status(RPL-661) 시험. 네트워크를 쓰지 않는다: fetch 는 모두 주입한 가짜다.
// 실제 진입점 확인은 인자 오류(네트워크 전에 끝남)만 실행한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEVAI_SERVICES,
  MAX_BODY_BYTES,
  REQUEST_TIMEOUT_MS,
  checkDevaiServices,
  devaiExitCode,
  runDevaiStatus,
  toDevaiJson,
} from "./lib/devai-status.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const moduleSource = fs.readFileSync(path.join(repoRoot, "scripts", "lib", "devai-status.mjs"), "utf8");

const OAUTH_URL = "https://oauth.devai.ranikunlabs.com/.well-known/oauth-authorization-server";
const WEB_URL = "https://devai.ranikunlabs.com/";
const MCP_URL = "https://mcp.devai.ranikunlabs.com/mcp";
const ISSUER = "https://oauth.devai.ranikunlabs.com";

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error });
  }
}

// 주소별 응답을 정하는 가짜 fetch. route(init) 는 Response 를 돌려주거나 던진다.
function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const route = routes[url];
    if (!route) throw new TypeError("fetch failed");
    return route(init);
  };
  return { fetchImpl, calls };
}

const html = () => new Response("<!doctype html><html><body>devai</body></html>", {
  status: 200,
  headers: { "content-type": "text/html; charset=utf-8" },
});
const oauthOk = () => new Response(JSON.stringify({ issuer: ISSUER, token_endpoint: `${ISSUER}/token` }), {
  status: 200,
  headers: { "content-type": "application/json" },
});
const mcp405 = () => new Response(null, { status: 405 });
const okRoutes = { [WEB_URL]: html, [OAUTH_URL]: oauthOk, [MCP_URL]: mcp405 };
// AbortSignal.timeout 의 타이머는 unref 라 이것만으로는 프로세스가 살아 있지 않는다. 기다리는 동안 살아 있도록 ref 타이머를 건다.
const hangs = init => new Promise((_, reject) => {
  const keepAlive = setInterval(() => {}, 1000);
  init.signal.addEventListener("abort", () => {
    clearInterval(keepAlive);
    reject(init.signal.reason);
  });
});

async function run(routes, args = ["status"], extra = {}) {
  const { fetchImpl, calls } = fakeFetch(routes);
  const out = [];
  const err = [];
  const code = await runDevaiStatus(args, {
    fetchImpl,
    timeoutMs: 100,
    out: line => out.push(line),
    err: line => err.push(line),
    ...extra,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), calls };
}

function stateOf(result, id) {
  return result.services.find(service => service.name === id);
}

await test("정상: 세 곳 모두 응답하면 종료 0, 텍스트에 '응답함'과 로그인 성공 아님 문구", async () => {
  const { code, out, calls } = await run(okRoutes);
  assert.equal(code, 0);
  assert.equal(calls.length, 3);
  assert.equal((out.match(/^- .+: 응답함 \(/gm) || []).length, 3);
  assert.match(out, /로그인이나 연결 성공을 뜻하지 않습니다/);
});

await test("정상: --json 은 고정 필드 schemaVersion·checkedAt·services[name,state,httpStatus,ms] 만 낸다", async () => {
  const { code, out } = await run(okRoutes, ["status", "--json"]);
  assert.equal(code, 0);
  const parsed = JSON.parse(out);
  assert.deepEqual(Object.keys(parsed).sort(), ["checkedAt", "schemaVersion", "services"]);
  assert.equal(parsed.schemaVersion, 1);
  assert.match(parsed.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(parsed.services.map(service => service.name), ["web", "oauth", "mcp"]);
  for (const service of parsed.services) {
    assert.deepEqual(Object.keys(service).sort(), ["httpStatus", "ms", "name", "state"]);
    assert.equal(service.state, "responded");
    assert.equal(typeof service.ms, "number");
  }
  assert.equal(parsed.services[2].httpStatus, 405);
});

await test("시간 초과: 세 곳 모두 멈추면 응답 없음, 종료 1, 인터넷 확인 안내", async () => {
  const { code, out } = await run({ [WEB_URL]: hangs, [OAUTH_URL]: hangs, [MCP_URL]: hangs });
  assert.equal(code, 1);
  assert.equal((out.match(/응답 없음/g) || []).length, 3);
  assert.match(out, /시간 초과/);
  assert.match(out, /인터넷 연결을 먼저 확인/);
});

await test("잘못된 issuer: 종료 1, 예상과 다름, 서버 문자열(제어 문자 포함)은 출력되지 않음", async () => {
  const evil = () => new Response(JSON.stringify({ issuer: "https://evil.example\u001b[31m" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  const { code, out } = await run({ ...okRoutes, [OAUTH_URL]: evil });
  assert.equal(code, 1);
  assert.match(out, /예상과 다름/);
  assert.match(out, /issuer 불일치/);
  assert.doesNotMatch(out, /evil|\u001b/);
});

await test("JSON 아님: 200 이지만 JSON 이 아니면 예상과 다름", async () => {
  const notJson = () => new Response("<html>not json</html>", { status: 200, headers: { "content-type": "application/json" } });
  const r = await run({ ...okRoutes, [OAUTH_URL]: notJson }, ["status", "--json"]);
  assert.equal(r.code, 1);
  const parsed = JSON.parse(r.out);
  assert.equal(stateOf(parsed, "oauth").state, "unexpected");
  assert.equal(stateOf(parsed, "oauth").httpStatus, 200);
});

await test("리다이렉트: 3xx 는 따라가지 않고 예상과 다름, fetch 는 redirect manual 로 한 번만 호출", async () => {
  const redirect = () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/steal" } });
  const r = await run({ ...okRoutes, [WEB_URL]: redirect });
  assert.equal(r.code, 1);
  assert.match(r.out, /리다이렉트 응답\(따라가지 않음\)/);
  assert.doesNotMatch(r.out, /elsewhere|steal/);
  const webCalls = r.calls.filter(call => call.url === WEB_URL);
  assert.equal(webCalls.length, 1);
  assert.equal(webCalls[0].init.redirect, "manual");
});

await test("오프라인: 연결 실패는 응답 없음, 종료 1, 인터넷 확인 안내", async () => {
  const offline = async () => { throw new TypeError("fetch failed"); };
  const out = [];
  const code = await runDevaiStatus(["status"], { fetchImpl: offline, timeoutMs: 100, out: line => out.push(line), err: () => {} });
  assert.equal(code, 1);
  assert.match(out.join("\n"), /연결 실패/);
  assert.match(out.join("\n"), /인터넷 연결을 먼저 확인/);
});

await test("큰 응답: 본문이 상한을 넘으면 예상과 다름, 본문을 끝까지 읽지 않음", async () => {
  let pulled = 0;
  const big = () => {
    const stream = new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode("a".repeat(16 * 1024)));
        if (pulled > 100) controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
  };
  const r = await run({ ...okRoutes, [OAUTH_URL]: big }, ["status", "--json"]);
  assert.equal(r.code, 1);
  assert.equal(stateOf(JSON.parse(r.out), "oauth").state, "unexpected");
  assert.ok(pulled * 16 * 1024 <= MAX_BODY_BYTES + 32 * 1024, `읽은 양이 상한을 훨씬 넘음: ${pulled}`);
});

await test("웹: text/html 이 아니거나 html 태그가 없으면 예상과 다름", async () => {
  const plain = () => new Response("hello", { status: 200, headers: { "content-type": "text/plain" } });
  const r1 = await run({ ...okRoutes, [WEB_URL]: plain });
  assert.equal(r1.code, 1);
  assert.match(r1.out, /HTML이 아님/);
  const fakeHtml = () => new Response("hello", { status: 200, headers: { "content-type": "text/html" } });
  const r2 = await run({ ...okRoutes, [WEB_URL]: fakeHtml });
  assert.equal(r2.code, 1);
});

await test("MCP: 401 과 405 는 응답함, 200 은 예상과 다름", async () => {
  const r401 = await run({ ...okRoutes, [MCP_URL]: () => new Response(null, { status: 401 }) }, ["status", "--json"]);
  assert.equal(r401.code, 0);
  assert.equal(stateOf(JSON.parse(r401.out), "mcp").state, "responded");
  const r200 = await run({ ...okRoutes, [MCP_URL]: () => new Response("ok", { status: 200 }) }, ["status", "--json"]);
  assert.equal(r200.code, 1);
  assert.equal(stateOf(JSON.parse(r200.out), "mcp").state, "unexpected");
});

await test("메서드·헤더: GET, 고정 User-Agent, 인증·쿠키 헤더와 본문 없음, 주소는 고정 목록과 같음", async () => {
  const r = await run(okRoutes);
  assert.deepEqual(r.calls.map(call => call.url), [WEB_URL, OAUTH_URL, MCP_URL]);
  for (const { init } of r.calls) {
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers["User-Agent"], "ohmyai-devai-status/1");
    const names = Object.keys(init.headers).map(name => name.toLowerCase());
    assert.deepEqual(names.filter(name => ["authorization", "cookie", "proxy-authorization"].includes(name)), []);
    assert.ok(init.signal, "요청마다 시간 제한 신호가 있어야 함");
  }
  assert.deepEqual(DEVAI_SERVICES.map(service => service.url), [WEB_URL, OAUTH_URL, MCP_URL]);
  assert.equal(REQUEST_TIMEOUT_MS, 5000);
});

await test("고정 값: 모듈은 환경변수를 읽지 않고 파일·저장소에 쓰지 않음", async () => {
  assert.doesNotMatch(moduleSource, /process\.env/);
  assert.doesNotMatch(moduleSource, /writeFile|appendFile|mkdirSync|createWriteStream/);
});

await test("병렬: 세 요청이 동시에 떠 있다(최대 동시 실행 3)", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const slow = route => async init => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, 20));
    inFlight -= 1;
    return route(init);
  };
  const routes = {
    [WEB_URL]: slow(html),
    [OAUTH_URL]: slow(oauthOk),
    [MCP_URL]: slow(mcp405),
  };
  await run(routes);
  assert.equal(maxInFlight, 3);
});

await test("인자 오류: 잘못된 인자는 종료 2, 네트워크 호출 없음", async () => {
  for (const args of [[], ["statu"], ["status", "--bogus"], ["status", "--json", "x"], ["--json"], ["status", "--json", "--json"]]) {
    const r = await run(okRoutes, args);
    assert.equal(r.code, 2, JSON.stringify(args));
    assert.equal(r.calls.length, 0, JSON.stringify(args));
    assert.match(r.err, /usage: ohmyai devai status \[--json\]/);
  }
});

await test("종료 코드 규칙: 모두 responded 면 0, 하나라도 아니면 1", async () => {
  const mk = states => ({ services: states.map(state => ({ state })) });
  assert.equal(devaiExitCode(mk(["responded", "responded", "responded"])), 0);
  assert.equal(devaiExitCode(mk(["responded", "no_response", "responded"])), 1);
  assert.equal(devaiExitCode(mk(["responded", "unexpected", "responded"])), 1);
});

await test("JSON 변환: 내부 label·detail 은 JSON 에 나오지 않음", async () => {
  const result = await checkDevaiServices({ fetchImpl: fakeFetch(okRoutes).fetchImpl, timeoutMs: 100 });
  const json = JSON.stringify(toDevaiJson(result));
  assert.doesNotMatch(json, /label|detail|응답함/);
});

await test("실제 진입점: devai 인자 오류는 종료 2 와 사용법만 낸다(네트워크 전에 끝남)", async () => {
  const r = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "oh-my-ai.mjs"), "devai", "status", "--bogus"], {
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: ohmyai devai status \[--json\]/);
  assert.equal(r.stdout, "");
});

await test("헤더는 받았지만 본문이 멈춘 경우: 시간 초과로 응답 없음, 종료 1", async () => {
  // 헤더(200, HTML)는 즉시 오고 본문은 끝나지 않는다. 실제 fetch 처럼 신호(abort)에서 본문 스트림도 실패시킨다.
  const stallBody = init => {
    const stream = new ReadableStream({
      start(controller) {
        const keepAlive = setInterval(() => {}, 1000); // unref 타이머만으로는 프로세스가 기다리지 않는다
        init.signal.addEventListener("abort", () => {
          clearInterval(keepAlive);
          controller.error(init.signal.reason);
        });
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/html" } });
  };
  const started = Date.now();
  const r = await run({ ...okRoutes, [WEB_URL]: stallBody }, ["status", "--json"]);
  assert.equal(r.code, 1);
  const web = stateOf(JSON.parse(r.out), "web");
  assert.equal(web.state, "no_response");
  assert.equal(web.httpStatus, null);
  assert.ok(Date.now() - started < 5000, "시간 제한(100ms 주입) 안에 끝나야 함");
  const text = await run({ ...okRoutes, [WEB_URL]: stallBody });
  assert.match(text.out, /웹 화면: 응답 없음 \(시간 초과, \d+ ms\)/);
});

await test("텍스트: 응답함 줄에 '응답함'이 한 번만 나오고 세부 사유가 붙지 않는다", async () => {
  const { out } = await run(okRoutes);
  const lines = out.split("\n").filter(line => line.startsWith("- "));
  assert.equal(lines.length, 3);
  for (const line of lines) assert.match(line, /^- .+: 응답함 \(HTTP \d+, \d+ ms\)$/);
});

await test("일부만 무응답: 서비스 문제일 수 있다는 안내와 방화벽·프록시 확인, 인터넷 먼저 안내는 없음", async () => {
  const { code, out } = await run({ ...okRoutes, [MCP_URL]: hangs });
  assert.equal(code, 1);
  assert.match(out, /해당 서비스 문제일 수 있음\. 계속되면 이 PC의 방화벽·프록시 확인/);
  assert.doesNotMatch(out, /인터넷 연결을 먼저 확인/);
});

await test("셋 다 무응답: 인터넷 연결을 먼저 확인 안내, 서비스 문제 안내는 없음", async () => {
  const { out } = await run({ [WEB_URL]: hangs, [OAUTH_URL]: hangs, [MCP_URL]: hangs });
  assert.match(out, /인터넷 연결을 먼저 확인/);
  assert.doesNotMatch(out, /해당 서비스 문제일 수 있음/);
});

let failed = 0;
for (const r of results) {
  if (r.ok) console.log(`PASS ${r.name}`);
  else {
    failed += 1;
    console.log(`FAIL ${r.name}\n  ${r.error.message.split("\n").slice(0, 8).join("\n  ")}`);
  }
}
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed > 0) process.exit(1);
