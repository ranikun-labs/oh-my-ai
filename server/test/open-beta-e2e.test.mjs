// Open Beta E2E 실행기(server/deploy/scripts/open-beta-e2e.mjs) 단위 시험 (RPL-547).
// 네트워크를 호출하지 않는다. 가짜 fetch가 Identity 모의 서버 역할을 한다. 시험 값은 모두 가짜다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Masker, STEPS, buildPlan, finalize, main, runE2E, validateConfig } from "../deploy/scripts/open-beta-e2e.mjs";

const SCRIPT = fileURLToPath(new URL("../deploy/scripts/open-beta-e2e.mjs", import.meta.url));
const PASSWORD = "pw-FAKE-0123456789";
const CODE = "code-FAKE-987654";
const EMAIL = "tester-fake@example.test";

const RAW = {
  identityOrigin: "http://127.0.0.1:9", // loopback 모의 대상
  feOrigin: "https://fe.example.test",
  accessTokenPath: "data.accessToken",
  errorCodeField: "error",
  refreshCookieName: "rt_cookie",
  requests: {
    signup: { method: "POST", path: "/t/signup", okStatus: [202], body: { email: "${email}", password: "${password}" } },
    verify: { method: "POST", path: "/t/verify", okStatus: [200], body: { email: "${email}", code: "${code}" } },
    login: { method: "POST", path: "/t/login", okStatus: [200], body: { email: "${email}", password: "${password}" } },
    refresh: { method: "POST", path: "/t/refresh", okStatus: [200] },
    logout: { method: "POST", path: "/t/logout", okStatus: [204] },
  },
};
const NON_AUTO_MANUAL_S4 = { S4: { status: "PASS", note: "브라우저 저장소 점검 결과 없음 확인(시험용)" } };

/** 모의 Identity: 회전·재사용 시 family 폐기·Origin 정확 일치·미인증 로그인 거부. */
function mockServer(opts = {}) {
  const st = { verified: false, family: 0, current: null, used: new Set(), seq: 0, calls: [], loggedOut: new Set() };
  const newRt = () => { st.seq += 1; return `RT-SECRET-${st.family}-${st.seq}`; };
  const json = (status, body, headers = []) => {
    const h = new Headers({ "content-type": "application/json" });
    for (const [k, v] of headers) h.append(k, v);
    return new Response(body === null ? null : JSON.stringify(body), { status, headers: h });
  };
  const cookieHeader = (v) => ["set-cookie", `rt_cookie=${v}; HttpOnly; Secure; SameSite=Strict; Path=/`];
  const fetch = async (url, init = {}) => {
    const u = new URL(url); st.calls.push(`${init.method} ${u.pathname}`);
    const hd = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const cookie = /rt_cookie=([^;]+)/.exec(hd.cookie ?? "")?.[1];
    switch (u.pathname) {
      case "/t/signup": return json(202, null);
      case "/t/verify": return JSON.parse(init.body).code === CODE ? (st.verified = true, json(200, {})) : json(400, { error: "invalid_code" });
      case "/t/login":
        if (!st.verified && !opts.issueBeforeVerify) return json(403, { error: "email_not_verified" });
        st.family += 1; st.current = newRt();
        return json(200, { data: { accessToken: `AT-SECRET-${st.seq}` } }, [cookieHeader(st.current)]);
      case "/t/refresh": {
        if (hd.origin && hd.origin !== "https://fe.example.test") return json(403, { error: "origin_denied" });
        if (!cookie || st.loggedOut.has(cookie) || (st.used.has(cookie) && !opts.noFamilyRevoke)) { st.current = null; return json(401, { error: "invalid_grant" }); }
        if (cookie !== st.current) return json(401, { error: "invalid_grant" });
        st.used.add(cookie); st.current = newRt();
        return json(200, { data: { accessToken: `AT-SECRET-${st.seq}` } }, [cookieHeader(st.current), ["cache-control", "no-store"]]);
      }
      case "/t/logout":
        if (hd.origin && hd.origin !== "https://fe.example.test") return json(403, { error: "origin_denied" });
        st.loggedOut.add(cookie); st.current = null;
        return json(204, null, [["cache-control", "no-store"]]);
      default: return json(404, null);
    }
  };
  return { fetch, st };
}

const cfgOf = (raw = RAW) => validateConfig(raw);
async function execute(srv, { code = CODE, attest = true, manual = NON_AUTO_MANUAL_S4, raw = RAW } = {}) {
  const masker = new Masker();
  const r = await runE2E(cfgOf(raw), { fetch: srv.fetch, masker, secrets: { email: EMAIL, password: PASSWORD }, getHumanInput: async () => code ?? undefined, attest: { sesRealPath: attest }, manual });
  return { r, masker, text: masker.scrub(JSON.stringify(r)) };
}
const byId = (r) => Object.fromEntries(r.steps.map((s) => [s.id, s]));

describe("dry-run", () => {
  test("네트워크를 호출하지 않고 전체 단계 계획을 낸다", () => {
    const plan = buildPlan(cfgOf());
    assert.equal(plan.mode, "dry-run");
    assert.equal(plan.network, false);
    assert.deepEqual(plan.plan.map((p) => p.id), STEPS.map((s) => s[0]));
  });
  test("main은 --execute 없이는 fetch를 호출하지 않고 출시 판정 PASS(0)를 내지 않는다", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "obe-"));
    try {
      const f = path.join(dir, "c.json"); writeFileSync(f, JSON.stringify(RAW));
      const out = []; let called = 0;
      const code = await main(["--config", f], {}, { out: (s) => out.push(s), err: () => {} }, async () => { called += 1; throw new Error("no"); });
      assert.equal(called, 0);
      assert.equal(code, 1);
      assert.match(out.join("\n"), /"mode": "dry-run"/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("설정이 없으면 기본값을 지어내지 않고 missing으로 보고한다", () => {
    const r = validateConfig({});
    assert.equal(r.ok, false);
    for (const k of ["identityOrigin", "feOrigin", "requests.login", "accessTokenPath", "refreshCookieName"]) assert.ok(r.missing.includes(k), k);
  });
  test("main --execute는 설정 누락이면 호출 없이 실패한다", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "obe-"));
    try {
      const f = path.join(dir, "c.json"); writeFileSync(f, "{}");
      let called = 0;
      const code = await main(["--config", f, "--execute"], {}, { out: () => {}, err: () => {} }, async () => { called += 1; });
      assert.equal(code, 1); assert.equal(called, 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("CLI 직접 실행 dry-run도 종료 코드 1, 비밀값 없음", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "obe-"));
    try {
      const f = path.join(dir, "c.json"); writeFileSync(f, JSON.stringify(RAW));
      const p = spawnSync(process.execPath, [SCRIPT, "--config", f], { encoding: "utf8", env: { ...process.env, OBE_PASSWORD: PASSWORD } });
      assert.equal(p.status, 1);
      assert.ok(!p.stdout.includes(PASSWORD));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("설정 검사", () => {
  test("https가 아닌 비-loopback Origin은 거부한다", () => {
    assert.throws(() => validateConfig({ ...RAW, identityOrigin: "http://dev.example.test" }), /https/);
  });
  test("Origin에 경로·인증 정보를 넣을 수 없다", () => {
    assert.throws(() => validateConfig({ ...RAW, identityOrigin: "https://u:p@dev.example.test" }));
    assert.throws(() => validateConfig({ ...RAW, identityOrigin: "https://dev.example.test/x" }));
  });
  test("okStatus가 없으면 누락이다(기대 상태를 지어내지 않는다)", () => {
    const raw = structuredClone(RAW); delete raw.requests.login.okStatus;
    assert.ok(validateConfig(raw).missing.includes("requests.login.okStatus"));
  });
});

describe("실행과 집계", () => {
  test("모의 서버에서 자동 단계는 PASS, 사람·범위 밖 단계는 NOT_RUN, 출시 판정은 HOLD", async () => {
    const { r } = await execute(mockServer());
    const s = byId(r);
    for (const id of ["S1", "S2", "S3", "S4", "S7-W", "S8-W", "S9"]) assert.equal(s[id].status, "PASS", id);
    for (const id of ["S5", "S6", "S7-M", "S8-M", "S10", "S12", "S3a"]) assert.equal(s[id].status, "NOT_RUN", id);
    assert.equal(s.S9a.status, "NOT_RUN"); // 2~4번 UNKNOWN
    assert.deepEqual(s.S9a.evidence.unknownCases, [2, 3, 4]);
    assert.equal(r.verdict, "HOLD");
    assert.match(r.verdictReason, /loopback/);
    assert.equal(s.S0.status, "NOT_RUN"); // alpha 설정 없음
  });
  test("토큰·쿠키·코드·비밀번호·이메일이 출력에 없다", async () => {
    const { text } = await execute(mockServer());
    for (const secret of ["AT-SECRET", "RT-SECRET", PASSWORD, CODE, EMAIL]) assert.ok(!text.includes(secret), secret);
  });
  test("Masker는 등록된 값을 어떤 문자열에서도 지운다", () => {
    const m = new Masker(); m.add("abcdef-secret");
    assert.equal(m.scrub("x abcdef-secret y abcdef-secret"), "x [MASKED] y [MASKED]");
  });
  test("main이 입력 파일 코드로 실행하고 출력에 비밀이 없다", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "obe-"));
    try {
      const c = path.join(dir, "c.json"); const i = path.join(dir, "i.json");
      writeFileSync(c, JSON.stringify(RAW));
      writeFileSync(i, JSON.stringify({ email: EMAIL, password: PASSWORD, code: CODE, sesRealPathConfirmed: true, manual: NON_AUTO_MANUAL_S4 }));
      const out = []; const srv = mockServer();
      const code = await main(["--config", c, "--execute", "--inputs", i], {}, { out: (s) => out.push(s), err: () => {} }, srv.fetch);
      const text = out.join("\n");
      assert.equal(code, 1); // loopback → HOLD
      for (const secret of ["AT-SECRET", "RT-SECRET", PASSWORD, CODE, EMAIL]) assert.ok(!text.includes(secret), secret);
      assert.ok(srv.st.calls.includes("POST /t/verify"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("인증 코드 입력이 없으면 S3은 NOT_RUN이고 이후 단계는 PASS가 되지 않는다", async () => {
    const { r } = await execute(mockServer(), { code: null });
    const s = byId(r);
    assert.equal(s.S3.status, "NOT_RUN");
    for (const id of ["S4", "S7-W", "S8-W", "S9"]) assert.equal(s[id].status, "NOT_RUN", id);
    assert.equal(r.verdict, "HOLD");
  });
  test("실제 SES 경로 확인 서약이 없으면 S3은 PASS가 아니다", async () => {
    const { r } = await execute(mockServer(), { attest: false });
    assert.equal(byId(r).S3.status, "NOT_RUN");
    assert.match(byId(r).S3.reason, /SES/);
  });
  test("access 저장 위치 점검 입력이 없으면 S4는 PASS가 아니다", async () => {
    const { r } = await execute(mockServer(), { manual: {} });
    assert.equal(byId(r).S4.status, "NOT_RUN");
  });
  test("미인증인데 토큰이 발급되면 S2 FAIL, 뒤 단계는 BLOCKED(NOT_RUN)", async () => {
    const { r } = await execute(mockServer({ issueBeforeVerify: true }));
    const s = byId(r);
    assert.equal(s.S2.status, "FAIL");
    assert.equal(s.S3.status, "NOT_RUN"); assert.match(s.S3.reason, /BLOCKED: S2/);
    assert.equal(s.S9.status, "NOT_RUN");
  });
  test("재사용 감지가 없으면(family 미폐기) S8-W FAIL", async () => {
    const { r } = await execute(mockServer({ noFamilyRevoke: true }));
    assert.equal(byId(r)["S8-W"].status, "FAIL");
  });
  test("모의 서버가 다른 Origin을 통과시키면 S9a FAIL", async () => {
    const srv = mockServer(); const orig = srv.fetch;
    srv.fetch = async (url, init) => { const h = { ...(init?.headers ?? {}) }; if (h.origin === "https://other-origin.invalid") h.origin = "https://fe.example.test"; return orig(url, { ...init, headers: h }); };
    const { r } = await execute(srv);
    assert.equal(byId(r).S9a.status, "FAIL");
  });
  test("S0(smoke)가 FAIL이면 S1 이후는 시작하지 않고 BLOCKED(NOT_RUN)이다", async () => {
    const raw = { ...RAW, alpha: { mcpUrl: "https://mcp.example.test/mcp" } };
    const srv = mockServer();
    const fetch = async (url, init) => new URL(url).host === "mcp.example.test" ? new Response(null, { status: 200 }) : srv.fetch(url, init);
    const r = await runE2E(cfgOf(raw), { fetch, masker: new Masker(), secrets: { email: EMAIL, password: PASSWORD }, getHumanInput: async () => CODE, attest: { sesRealPath: true }, manual: {} });
    assert.equal(byId(r).S0.status, "FAIL");
    assert.equal(byId(r).S1.status, "NOT_RUN");
    assert.match(byId(r).S1.reason, /BLOCKED: S0/);
    assert.equal(srv.st.calls.length, 0);
    assert.equal(r.verdict, "HOLD");
  });
  test("S0 단독 성공(smoke만)은 로그인·E2E 성공으로 집계되지 않는다", async () => {
    const raw = { ...RAW, alpha: { mcpUrl: "https://mcp.example.test/mcp" } };
    const srv = mockServer();
    const fetch = async (url, init) => new URL(url).host === "mcp.example.test" ? new Response(null, { status: 404 }) : srv.fetch(url, init);
    const r = await runE2E(cfgOf(raw), { fetch, masker: new Masker(), secrets: { email: EMAIL, password: PASSWORD }, getHumanInput: async () => undefined, attest: {}, manual: {} });
    assert.equal(byId(r).S4.status, "NOT_RUN");
    assert.equal(byId(r).S1.status === "PASS" || byId(r).S1.status === "NOT_RUN", true);
    assert.equal(r.verdict, "HOLD");
  });
});

describe("출시 판정", () => {
  const all = (status) => Object.fromEntries(STEPS.map(([id]) => [id, { status }]));
  test("모든 단계 PASS + 비-loopback일 때만 PASS", () => {
    assert.equal(finalize(all("PASS"), { cfg: { loopback: false } }).verdict, "PASS");
    assert.equal(finalize(all("PASS"), { cfg: { loopback: true } }).verdict, "HOLD");
  });
  test("NOT_RUN 하나라도 있으면 HOLD", () => {
    const r = all("PASS"); r.S12 = { status: "NOT_RUN", reason: "x" };
    assert.equal(finalize(r, { cfg: { loopback: false } }).verdict, "HOLD");
  });
  test("FAIL 하나라도 있으면 HOLD", () => {
    const r = all("PASS"); r.S6 = { status: "FAIL" };
    const f = finalize(r, { cfg: { loopback: false } });
    assert.equal(f.verdict, "HOLD"); assert.equal(f.counts.FAIL, 1);
  });
});
