// 요청 검사 순수 함수 (RPL-292). 입력은 요청 메타데이터뿐이다. Node http와 람다 어댑터가 같은 함수를 쓴다.
// 서로 다른 IP를 주입해야 하므로 HTTP 경로가 아니라 함수 수준에서 확인한다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createRequestGuard } from "../src/request-guard.mjs";

const TOKEN = "test-only-pilot-token-0123456789";
const OK = {
  host: "127.0.0.1:8787",
  origin: undefined,
  authorization: undefined,
  contentLength: 10,
  sourceIp: "10.0.0.1",
  path: "/mcp",
  method: "POST",
};

function request(overrides = {}) {
  return { ...OK, authorization: `Bearer ${TOKEN}`, ...overrides };
}

function makeClock(start = 1_000_020_000_000) { // 60초 창 경계에 맞춘 시작 시각
  const clock = { now: start };
  clock.fn = () => clock.now;
  return clock;
}

describe("(e) 한도: 서버 전체 31번째 요청은 429 (서로 다른 IP 주입)", () => {
  test("서버 전체 30회까지 통과하고 31번째는 429다", () => {
    const clock = makeClock();
    const guard = createRequestGuard({
      pilotToken: TOKEN, requestLimit: { serverPerMinute: 30, ipPerMinute: 20, now: clock.fn },
    });
    for (let i = 0; i < 30; i += 1) {
      const result = guard.check(request({ sourceIp: `10.0.0.${i + 1}` }));
      assert.equal(result.ok, true, `요청 ${i + 1}`);
    }
    const blocked = guard.check(request({ sourceIp: "10.0.1.1" }));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers["Retry-After"]) >= 1);
  });

  test("창이 지나면 서버 전체 카운터가 초기화된다", () => {
    const clock = makeClock();
    const guard = createRequestGuard({
      pilotToken: TOKEN, requestLimit: { serverPerMinute: 2, ipPerMinute: 20, now: clock.fn },
    });
    assert.equal(guard.check(request({ sourceIp: "10.0.0.1" })).ok, true);
    assert.equal(guard.check(request({ sourceIp: "10.0.0.2" })).ok, true);
    assert.equal(guard.check(request({ sourceIp: "10.0.0.3" })).status, 429);
    clock.now += 60_000;
    assert.equal(guard.check(request({ sourceIp: "10.0.0.3" })).ok, true);
  });

  test("Retry-After는 창이 끝날 때까지 남은 초다 (30초 지난 시점이면 30 안팎)", () => {
    const clock = makeClock();
    const guard = createRequestGuard({
      pilotToken: TOKEN, requestLimit: { serverPerMinute: 1, ipPerMinute: 20, now: clock.fn },
    });
    guard.check(request());
    clock.now += 30_000;
    const blocked = guard.check(request());
    assert.equal(blocked.status, 429);
    assert.equal(Number(blocked.headers["Retry-After"]), 30);
  });
});

describe("(e) 한도: 같은 IP 21번째는 429", () => {
  test("IP당 20회까지 통과하고 21번째는 429다, 다른 IP는 영향이 없다", () => {
    const clock = makeClock();
    const guard = createRequestGuard({
      pilotToken: TOKEN, requestLimit: { serverPerMinute: 30, ipPerMinute: 20, now: clock.fn },
    });
    for (let i = 0; i < 20; i += 1) assert.equal(guard.check(request({ sourceIp: "10.0.0.9" })).ok, true);
    const blocked = guard.check(request({ sourceIp: "10.0.0.9" }));
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers["Retry-After"] !== undefined);
    assert.equal(guard.check(request({ sourceIp: "10.0.0.10" })).ok, true);
  });

  test("IP 맵은 창이 바뀌면 비워진다 (메모리 상한)", () => {
    const clock = makeClock();
    const guard = createRequestGuard({
      pilotToken: TOKEN, requestLimit: { serverPerMinute: 1000, ipPerMinute: 1, now: clock.fn },
    });
    assert.equal(guard.check(request({ sourceIp: "10.0.0.1" })).ok, true);
    assert.equal(guard.check(request({ sourceIp: "10.0.0.1" })).status, 429);
    clock.now += 60_000;
    assert.equal(guard.check(request({ sourceIp: "10.0.0.1" })).ok, true);
  });
});

describe("(b) 인증 실패 요청은 한도 카운터를 소진하지 않는다", () => {
  test("실패 요청 50건 뒤에도 같은 IP의 정상 요청 20회가 모두 통과한다", () => {
    const clock = makeClock();
    const guard = createRequestGuard({
      pilotToken: TOKEN, requestLimit: { serverPerMinute: 30, ipPerMinute: 20, now: clock.fn },
    });
    for (let i = 0; i < 50; i += 1) {
      const result = guard.check(request({ authorization: "Bearer wrong-token-value" }));
      assert.equal(result.status, 401);
    }
    assert.equal(guard.stats.authFailed, 50);
    for (let i = 0; i < 20; i += 1) assert.equal(guard.check(request()).ok, true, `정상 요청 ${i + 1}`);
  });
});

describe("검사 순서와 실패 응답", () => {
  test("Host가 허용 목록 밖이면 403 (토큰이 맞아도)", () => {
    const guard = createRequestGuard({ pilotToken: TOKEN, allowedHosts: [] });
    const result = guard.check(request({ host: "evil.example" }));
    assert.equal(result.status, 403);
  });

  test("토큰이 없으면 401과 고정 WWW-Authenticate 헤더", () => {
    const guard = createRequestGuard({ pilotToken: TOKEN });
    const result = guard.check({ ...OK });
    assert.equal(result.ok, false);
    assert.equal(result.status, 401);
    assert.deepEqual(result.headers, { "WWW-Authenticate": 'Bearer realm="oh-my-ai"' });
  });

  test("Content-Length가 256KB를 넘으면 토큰보다 먼저 413", () => {
    const guard = createRequestGuard({ pilotToken: TOKEN });
    const result = guard.check({ ...OK, authorization: undefined, contentLength: 256 * 1024 + 1 });
    assert.equal(result.status, 413);
  });

  test("GET은 405, 다른 경로는 404 (기존 문구 유지)", () => {
    const guard = createRequestGuard({ pilotToken: TOKEN });
    assert.equal(guard.check(request({ method: "GET" })).status, 405);
    assert.equal(guard.check(request({ path: "/other" })).status, 404);
  });

  test("토큰 면제 경로 목록은 기본 빈 목록이고, 목록에 든 경로만 토큰 검사를 건너뛴다", () => {
    const guard = createRequestGuard({ pilotToken: TOKEN, exemptTokenPaths: [] });
    assert.equal(guard.check({ ...OK, path: "/.well-known/oauth-protected-resource/mcp", authorization: undefined }).status, 404);
  });

  test("거부 응답의 어디에도 토큰 값이 없다", () => {
    const clock = makeClock();
    const guard = createRequestGuard({
      pilotToken: TOKEN, requestLimit: { serverPerMinute: 1, ipPerMinute: 1, now: clock.fn },
    });
    const results = [
      guard.check({ ...OK }),
      guard.check(request({ authorization: "Bearer nope" })),
      guard.check(request()),
      guard.check(request()),
    ];
    for (const result of results) {
      assert.ok(!JSON.stringify(result).includes(TOKEN), "결과에 토큰이 있다");
    }
  });
});

describe("(c) 설정 검사 (fail closed)", () => {
  test("비-루프백 허용 호스트와 토큰 없음이면 던진다", () => {
    assert.throws(() => createRequestGuard({ allowedHosts: ["pilot.example.com"] }));
  });

  test("루프백만 허용하고 토큰이 없으면 던지지 않는다 (로컬 호환)", () => {
    assert.doesNotThrow(() => createRequestGuard({}));
  });
});
