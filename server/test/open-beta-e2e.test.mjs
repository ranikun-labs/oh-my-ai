// Open Beta E2E 실행기(server/deploy/scripts/open-beta-e2e.mjs) 단위 시험 (RPL-547).
// 네트워크를 호출하지 않는다. 가짜 fetch가 Identity 모의 서버 역할을 한다. 시험 값은 모두 가짜다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isSafePath, judgeDeployed, judgeManual, Masker, mergeManual, OPTIONAL_STEPS, STEPS, buildPlan, finalize, main, render, runE2E, validateConfig } from "../deploy/scripts/open-beta-e2e.mjs";

const SCRIPT = fileURLToPath(new URL("../deploy/scripts/open-beta-e2e.mjs", import.meta.url));
const LOGIN_ID = "fake-login-id";
const PASSWORD = "pw-FAKE-0123456789";
const CODE = "code-FAKE-987654";
const EMAIL = "tester-fake@example.test";
const SECRETS = { loginId: LOGIN_ID, email: EMAIL, password: PASSWORD };
const ALL_SECRETS = ["AT-SECRET", "RT-SECRET", PASSWORD, CODE, EMAIL, LOGIN_ID];
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const COMMITS = { mcp: SHA_A, oauth: SHA_B };

const RAW = {
  identityOrigin: "http://127.0.0.1:9", // loopback 모의 대상
  feOrigin: "https://fe.example.test",
  accessTokenPath: "data.accessToken",
  errorCodeField: "error",
  refreshCookieName: "rt_cookie",
  notGrantedErrorCode: "not_granted",
  targetCommits: COMMITS,
  alpha: { mcpUrl: "https://mcp.example.test/mcp" },
  requests: {
    signup: { method: "POST", path: "/t/signup", okStatus: [202], body: { loginId: "${loginId}", email: "${email}", password: "${password}" } },
    verify: { method: "POST", path: "/t/verify", okStatus: [200], body: { loginId: "${loginId}", code: "${code}" } },
    login: { method: "POST", path: "/t/login", okStatus: [200], body: { loginId: "${loginId}", password: "${password}" } },
    refresh: { method: "POST", path: "/t/refresh", okStatus: [200], body: {} },
    logout: { method: "POST", path: "/t/logout", okStatus: [204], body: {} },
  },
};
const MANUAL_S4 = { S4: { status: "PASS", note: "브라우저 저장소 점검(시험용)" } };

/** 모의 Identity: 미인증·미승인 로그인 거부, 회전·재사용 시 family 폐기, Origin 정확 일치. */
function mockServer(opts = {}) {
  const st = { verified: false, granted: false, family: 0, current: null, used: new Set(), seq: 0, calls: [], loggedOut: new Set() };
  const newRt = () => { st.seq += 1; return `RT-SECRET-${st.family}-${st.seq}`; };
  const json = (status, body, headers = []) => {
    const h = new Headers({ "content-type": "application/json" });
    for (const [k, v] of headers) h.append(k, v);
    return new Response(body === null ? null : JSON.stringify(body), { status, headers: h });
  };
  const cookieHeader = (v) => ["set-cookie", `rt_cookie=${v}; HttpOnly; Secure; SameSite=Strict; Path=/`];
  const originBad = (origin) => (origin === undefined ? !opts.allowNoOrigin : origin !== "https://fe.example.test");
  const fetch = async (url, init = {}) => {
    const u = new URL(url); st.calls.push(`${init.method} ${u.pathname}`);
    const hd = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const cookie = /rt_cookie=([^;]+)/.exec(hd.cookie ?? "")?.[1];
    switch (u.pathname) {
      case "/t/signup": return json(202, opts.signupIssuesToken ? { data: { accessToken: "AT-SECRET-signup" } } : {});
      case "/t/verify": return JSON.parse(init.body).code === CODE ? (st.verified = true, json(200, {})) : json(400, { error: "invalid_code" });
      case "/t/login":
        if (!st.verified && !opts.issueBeforeVerify) return json(opts.unverifiedStatus ?? 401, { error: "unauthenticated" });
        if (st.verified && !st.granted && !opts.issueBeforeGrant) return json(403, { error: opts.ungrantedCode ?? "not_granted" });
        st.family += 1; st.current = newRt();
        return json(200, { data: { accessToken: `AT-SECRET-${st.seq}` } }, [cookieHeader(st.current)]);
      case "/t/refresh": {
        if (originBad(hd.origin)) return json(403, { error: "origin_denied" });
        if (st.used.has(cookie) && opts.reuseStatus) return json(opts.reuseStatus, { error: "x" });
        if (!cookie || st.loggedOut.has(cookie) || (st.used.has(cookie) && !opts.noFamilyRevoke)) { st.current = null; return json(401, { error: "invalid_grant" }); }
        if (cookie !== st.current) return json(401, { error: "invalid_grant" });
        st.used.add(cookie); st.current = newRt();
        return json(200, { data: { accessToken: `AT-SECRET-${st.seq}` } }, [cookieHeader(st.current), ["cache-control", "no-store"]]);
      }
      case "/t/logout":
        if (originBad(hd.origin)) return json(403, { error: "origin_denied" });
        st.loggedOut.add(cookie); st.current = null;
        return json(204, null, [["cache-control", "no-store"]]);
      default: return json(404, null);
    }
  };
  return { fetch, st };
}

const SMOKE_PASS = async () => [{ step: "x", status: "PASS" }];
const RAW_ON = { ...RAW, alpha: { ...RAW.alpha, expectFlag: "on" } };
const cfgOf = (raw = RAW_ON) => validateConfig(raw);
/** 사람 입력 흉내. granted를 입력하면 모의 서버의 계정에도 권한이 생긴다. */
const human = (srv, { code = CODE, grant = true } = {}) => async (kind) => {
  if (kind === "code") return code ?? undefined;
  if (kind === "granted" && grant) { srv.st.granted = true; return "granted"; }
  return undefined;
};
async function execute(srv, { code = CODE, grant = true, attest = true, manual = MANUAL_S4, raw = RAW_ON, ...rest } = {}) {
  const masker = new Masker();
  const r = await runE2E(cfgOf(raw), {
    fetch: srv.fetch, masker, secrets: SECRETS, runSmoke: SMOKE_PASS, deployedCommits: COMMITS,
    getHumanInput: human(srv, { code, grant }), attest: { sesRealPath: attest }, manual, ...rest,
  });
  return { r, masker, text: render(r, masker) };
}
const byId = (r) => Object.fromEntries(r.steps.map((s) => [s.id, s]));

function withFiles(files, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "obe-"));
  const paths = {};
  for (const [name, value] of Object.entries(files)) { paths[name] = path.join(dir, `${name}.json`); writeFileSync(paths[name], JSON.stringify(value)); }
  return Promise.resolve(fn(paths)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("dry-run", () => {
  test("네트워크를 호출하지 않고 전체 단계 계획을 낸다", () => {
    const plan = buildPlan(cfgOf());
    assert.equal(plan.mode, "dry-run");
    assert.equal(plan.network, false);
    assert.deepEqual(plan.plan.map((p) => p.id), STEPS.map((s) => s[0]));
  });
  test("main은 --execute 없이는 fetch를 호출하지 않고 출시 판정 PASS(0)를 내지 않는다", () => withFiles({ c: RAW }, async ({ c }) => {
    const out = []; let called = 0;
    const code = await main(["--config", c], {}, { out: (s) => out.push(s), err: () => {} }, async () => { called += 1; throw new Error("no"); });
    assert.equal(called, 0);
    assert.equal(code, 1);
    assert.match(out.join("\n"), /"mode": "dry-run"/);
  }));
  test("설정이 없으면 기본값을 지어내지 않고 missing으로 보고한다", () => {
    const r = validateConfig({});
    assert.equal(r.ok, false);
    for (const k of ["identityOrigin", "feOrigin", "requests.login", "accessTokenPath", "refreshCookieName", "notGrantedErrorCode"]) assert.ok(r.missing.includes(k), k);
    assert.equal(r.missing.filter((m) => m.startsWith("targetCommits.")).length, 2);
  });
  test("main --execute는 설정 누락이면 호출 없이 실패한다", () => withFiles({ c: {} }, async ({ c }) => {
    let called = 0;
    const code = await main(["--config", c, "--execute"], {}, { out: () => {}, err: () => {} }, async () => { called += 1; });
    assert.equal(code, 1); assert.equal(called, 0);
  }));
  test("CLI 직접 실행 dry-run도 종료 코드 1, 비밀값 없음", () => withFiles({ c: RAW }, ({ c }) => {
    const p = spawnSync(process.execPath, [SCRIPT, "--config", c], { encoding: "utf8", env: { ...process.env, OBE_PASSWORD: PASSWORD } });
    assert.equal(p.status, 1);
    assert.ok(!p.stdout.includes(PASSWORD));
  }));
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
  test("시험 대상 커밋은 40자리 SHA만 받는다", () => {
    assert.ok(validateConfig({ ...RAW, targetCommits: { mcp: "abc1234", oauth: SHA_B } }).missing.some((m) => m.startsWith("targetCommits.mcp")));
  });
});

describe("배포 버전 확인 (V0)", () => {
  test("같으면 PASS, 다르면 FAIL, 읽지 않았으면 NOT_RUN", () => {
    assert.equal(judgeDeployed(COMMITS, COMMITS).status, "PASS");
    assert.equal(judgeDeployed(COMMITS, { mcp: SHA_B, oauth: SHA_B }).status, "FAIL");
    assert.equal(judgeDeployed(COMMITS, { mcp: SHA_A }).status, "NOT_RUN");
    assert.equal(judgeDeployed(COMMITS, undefined).status, "NOT_RUN");
  });
  for (const [name, deployedCommits, status] of [["다르면", { mcp: SHA_B, oauth: SHA_B }, "FAIL"], ["모르면", undefined, "NOT_RUN"]]) {
    test(`배포 버전이 ${name} 서버를 한 번도 호출하지 않는다`, async () => {
      const srv = mockServer(); let smoke = 0;
      const { r } = await execute(srv, { deployedCommits, runSmoke: async () => { smoke += 1; return SMOKE_PASS(); } });
      assert.equal(byId(r).V0.status, status);
      assert.match(byId(r).S0.reason, /BLOCKED: V0/);
      assert.equal(smoke, 0); assert.equal(srv.st.calls.length, 0);
      assert.equal(r.verdict, "HOLD");
    });
  }
});

describe("실행과 집계", () => {
  test("모의 서버에서 자동 단계는 PASS, 사람·범위 밖 단계는 NOT_RUN, 출시 판정은 HOLD", async () => {
    const { r } = await execute(mockServer());
    const s = byId(r);
    for (const id of ["V0", "S0", "S1", "S2", "S3", "S3b", "S3d", "S4", "S7-W", "S8-W", "S9a", "S9"]) assert.equal(s[id].status, "PASS", id);
    for (const id of ["S3a", "S3c", "S5", "S6", "S7-M", "S8-M", "S10", "S12", ...OPTIONAL_STEPS]) assert.equal(s[id].status, "NOT_RUN", id);
    assert.equal(r.verdict, "HOLD");
    assert.match(r.verdictReason, /loopback/);
  });
  test("배포됨·활성화됨·시험 통과를 따로 낸다", async () => {
    const { r } = await execute(mockServer());
    assert.deepEqual(r.stages, { deployed: "PASS", activated: { mcpOauth: "PASS", disconnect: "NOT_RUN", chatgpt: "NOT_RUN" }, tested: "NOT_RUN" });
  });
  test("토큰·쿠키·코드·비밀번호·아이디·이메일이 출력에 없다", async () => {
    const { text } = await execute(mockServer());
    for (const secret of ALL_SECRETS) assert.ok(!text.includes(secret), secret);
  });
  test("Masker는 등록된 값을 어떤 문자열에서도 지운다", () => {
    const m = new Masker(); m.add("abcdef-secret");
    assert.equal(m.scrub("x abcdef-secret y abcdef-secret"), "x [MASKED] y [MASKED]");
  });
  test("main이 입력 파일로 실행하고 출력에 비밀이 없다", () => {
    const srv = mockServer();
    return withFiles({ c: RAW_ON, i: { ...SECRETS, code: CODE, deployedCommits: COMMITS, sesRealPathConfirmed: true, manual: MANUAL_S4 } }, async ({ c, i }) => {
      const out = [];
      const code = await main(["--config", c, "--execute", "--inputs", i], {}, { out: (s) => out.push(s), err: () => {} }, srv.fetch, { runSmoke: SMOKE_PASS, getHumanInput: human(srv) });
      const text = out.join("\n");
      assert.equal(code, 1); // loopback → HOLD
      for (const secret of ALL_SECRETS) assert.ok(!text.includes(secret), secret);
      assert.ok(srv.st.calls.includes("POST /t/verify"));
      assert.equal(byId(JSON.parse(text)).S9.status, "PASS");
    });
  });
  test("인증 코드 입력이 없으면 S3은 NOT_RUN이고 이후 단계는 PASS가 되지 않는다", async () => {
    const { r } = await execute(mockServer(), { code: null });
    const s = byId(r);
    for (const id of ["S3", "S3b", "S3d", "S4", "S7-W", "S8-W", "S9"]) assert.equal(s[id].status, "NOT_RUN", id);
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
  test("서버 장애(503)는 거부로 세지 않는다", async () => {
    assert.equal(byId((await execute(mockServer({ unverifiedStatus: 503 }))).r).S2.status, "FAIL");
    assert.equal(byId((await execute(mockServer({ reuseStatus: 503 }))).r)["S8-W"].status, "FAIL");
  });
  test("재사용 감지가 없으면(family 미폐기) S8-W FAIL", async () => {
    const { r } = await execute(mockServer({ noFamilyRevoke: true }));
    assert.equal(byId(r)["S8-W"].status, "FAIL");
  });
  test("서버가 다른 Origin이나 Origin 없는 요청을 통과시키면 S9a FAIL", async () => {
    const srv = mockServer(); const orig = srv.fetch;
    srv.fetch = async (url, init) => { const h = { ...(init?.headers ?? {}) }; if (h.origin === "https://other-origin.invalid") h.origin = "https://fe.example.test"; return orig(url, { ...init, headers: h }); };
    assert.equal(byId((await execute(srv)).r).S9a.status, "FAIL");
    assert.equal(byId((await execute(mockServer({ allowNoOrigin: true }))).r).S9a.status, "FAIL");
  });
  test("S0(smoke)가 FAIL이면 S1 이후는 시작하지 않고 BLOCKED(NOT_RUN)이다", async () => {
    const srv = mockServer();
    const fetch = async (url, init) => new URL(url).host === "mcp.example.test" ? new Response(null, { status: 200 }) : srv.fetch(url, init);
    const { r } = await execute(srv, { fetch, runSmoke: undefined });
    assert.equal(byId(r).S0.status, "FAIL");
    assert.equal(byId(r).S1.status, "NOT_RUN");
    assert.match(byId(r).S1.reason, /BLOCKED: S0/);
    assert.equal(srv.st.calls.length, 0);
    assert.equal(r.verdict, "HOLD");
  });
  test("S0이 PASS가 아니면(설정 없음·일부 NOT_RUN·OFF 기준선) S1부터 호출 없이 BLOCKED", async () => {
    const noAlpha = structuredClone(RAW_ON); delete noAlpha.alpha;
    const off = { ...RAW, alpha: { ...RAW.alpha, expectFlag: "off" } };
    for (const opts of [{ raw: noAlpha }, { runSmoke: async () => [{ status: "PASS" }, { status: "NOT_RUN" }] }, { raw: off }]) {
      const srv = mockServer();
      const { r } = await execute(srv, opts);
      assert.equal(byId(r).S0.status, "NOT_RUN");
      for (const id of ["S1", "S2", "S3", "S3b", "S4", "S9"]) { assert.equal(byId(r)[id].status, "NOT_RUN", id); assert.match(byId(r)[id].reason, /BLOCKED: S0 PASS 아님/); }
      assert.equal(srv.st.calls.length, 0);
    }
  });
});

describe("가입·인증·로그인만으로 권한이 생기지 않는다 (S1·S3b·S3d)", () => {
  test("승인 전 로그인에서 토큰이 나오면 S3b FAIL이고 뒤 단계는 막힌다", async () => {
    const { r } = await execute(mockServer({ issueBeforeGrant: true }));
    assert.equal(byId(r).S3b.status, "FAIL");
    assert.match(byId(r).S4.reason, /BLOCKED: S3b FAIL/);
  });
  test("승인 전 거부 사유가 권한 없음이 아니면 S3b는 PASS가 아니다", async () => {
    const { r } = await execute(mockServer({ ungrantedCode: "unauthenticated" }));
    assert.equal(byId(r).S3b.status, "FAIL");
  });
  test("가입 응답이 토큰을 주면 S1 FAIL", async () => {
    assert.equal(byId((await execute(mockServer({ signupIssuesToken: true }))).r).S1.status, "FAIL");
  });
  test("운영자 부여 입력이 없으면 S4 이후는 호출하지 않는다", async () => {
    const srv = mockServer();
    const { r } = await execute(srv, { grant: false });
    assert.equal(byId(r).S3b.status, "PASS");
    assert.equal(byId(r).S3d.status, "NOT_RUN");
    assert.match(byId(r).S4.reason, /BLOCKED: S3d PASS 아님/);
    assert.ok(!srv.st.calls.includes("POST /t/refresh"));
  });
});

describe("사람 단계: 전제와 직접 관찰", () => {
  const seen = (...keys) => Object.fromEntries(keys.map((k) => [k, true]));
  test("서버 응답 코드만 적은 연결·호출은 PASS가 아니다", () => {
    const r = judgeManual("S5", { status: "PASS", note: "authorize 200, token 200" }, {});
    assert.equal(r.status, "NOT_RUN");
    assert.match(r.reason, /appConnected, toolsListed/);
    assert.equal(judgeManual("S6", { status: "PASS", note: "mcp 200" }, {}).status, "NOT_RUN");
    assert.equal(judgeManual("S5", { status: "PASS", note: "ok", observed: seen("appConnected", "toolsListed") }, {}).status, "PASS");
  });
  test("ChatGPT 등록·회수 명령·해제 스위치 전제가 없으면 NOT_RUN으로 남는다", () => {
    const observed = seen("appConnected", "toolsListed", "toolResultSeen", "otherClientToolResultSeen", "toolWorkedJustBefore", "completedShown", "accessDenied", "refreshDenied", "loginDenied");
    for (const [id, pre] of [["S5c", "chatgptClientRegistered"], ["S6c", "chatgptClientRegistered"], ["S10b", "chatgptClientRegistered"], ["S10c", "chatgptClientRegistered"], ["S11", "operatorRevokeCli"], ["S10", "disconnectEnabled"]]) {
      const m = { status: "PASS", note: "x", observed };
      assert.equal(judgeManual(id, m, {}).status, "NOT_RUN", id);
      assert.match(judgeManual(id, m, {}).reason, new RegExp(pre));
      assert.equal(judgeManual(id, m, { [pre]: true }).status, "PASS", id);
    }
  });
  test("해제는 access와 refresh 거부를 둘 다 봐야 PASS다", () => {
    const m = { status: "PASS", note: "x", observed: seen("toolWorkedJustBefore", "completedShown", "refreshDenied") };
    const r = judgeManual("S10", m, { disconnectEnabled: true });
    assert.equal(r.status, "NOT_RUN"); assert.match(r.reason, /accessDenied/);
  });
  test("전제가 없어도 FAIL은 숨기지 않는다", () => {
    assert.equal(judgeManual("S10b", { status: "FAIL", note: "다른 연결도 끊김" }, {}).status, "FAIL");
  });
  test("메모의 이메일·긴 값은 출력하지 않는다", () => {
    for (const note of [`계정 ${EMAIL}`, `값 ${"x".repeat(43)}`]) assert.doesNotMatch(JSON.stringify(judgeManual("S12", { status: "PASS", note }, {})), /example\.test|x{43}/);
  });
});

describe("사람 단계 합치기 (--merge)", () => {
  test("자동 단계 판정은 그대로 두고 사람 단계와 S4만 완성한다", async () => {
    const prior = JSON.parse((await execute(mockServer(), { manual: {} })).text);
    const r = mergeManual(prior, { manual: { ...MANUAL_S4, S6: { status: "PASS", note: "x", observed: { toolResultSeen: true } } } });
    const s = byId(r);
    assert.equal(s.S4.status, "PASS"); assert.equal(s.S4.source, "auto+manual");
    assert.equal(s.S6.status, "PASS");
    assert.deepEqual(s["S7-W"], byId(prior)["S7-W"]);
    assert.equal(r.verdict, "HOLD"); // 모의 결과는 합쳐도 HOLD
    assert.match(r.verdictReason, /loopback/);
  });
  test("실행되지 않은 자동 단계는 사람 입력으로 PASS가 되지 않는다", async () => {
    const prior = JSON.parse((await execute(mockServer(), { grant: false })).text);
    const manual = Object.fromEntries(STEPS.map(([id]) => [id, { status: "PASS", note: "x" }]));
    const s = byId(mergeManual(prior, { manual }));
    for (const id of ["S3d", "S4", "S7-W", "S9"]) assert.equal(s[id].status, "NOT_RUN", id);
  });
  test("dry-run 결과나 다른 파일은 거부한다", () => {
    assert.throws(() => mergeManual(buildPlan(cfgOf()), {}));
    assert.throws(() => mergeManual({ mode: "execute", steps: [] }, {}));
  });
  test("CLI --merge는 네트워크를 호출하지 않는다", async () => {
    const prior = JSON.parse((await execute(mockServer())).text);
    await withFiles({ p: prior, i: { manual: MANUAL_S4 } }, async ({ p, i }) => {
      let called = 0; const out = [];
      const code = await main(["--merge", p, "--inputs", i], {}, { out: (s) => out.push(s), err: () => {} }, async () => { called += 1; });
      assert.equal(code, 1); assert.equal(called, 0);
      assert.equal(JSON.parse(out.join("\n")).verdict, "HOLD");
    });
  });
});

describe("경로 경계 (F1-1)", () => {
  test("백슬래시·%2f·%5c·이중 슬래시·공백 경로는 설정 검사에서 거부된다", () => {
    for (const bad of ["/\\evil.example/s", "/a%2fb", "/a%5Cb", "//evil.example/s", "/a b", "/a\nb"]) {
      assert.equal(isSafePath(bad), false, bad);
      const raw = structuredClone(RAW); raw.requests.login.path = bad;
      assert.ok(validateConfig(raw).missing.includes("requests.login"), bad);
    }
    assert.equal(isSafePath("/t/login"), true);
  });
  test("검사를 통과한 경로가 설정 Origin 밖으로 해석되면 호출 전에 막는다", async () => {
    // validateConfig를 우회해 직접 만든 설정으로 2차 방어를 확인한다.
    const cfg = cfgOf(); cfg.config.requests.signup.path = "/\\evil.example/s";
    const srv = mockServer();
    const r = await runE2E(cfg, { fetch: srv.fetch, runSmoke: SMOKE_PASS, deployedCommits: COMMITS, masker: new Masker(), secrets: SECRETS, getHumanInput: async () => undefined });
    assert.equal(srv.st.calls.length, 0);
    assert.equal(byId(r).S1.status, "FAIL");
  });
});

describe("manual 서약 집계 (F1-2)", () => {
  test("manual PASS가 있으면 counts를 나누고 verdictReason에 서약 건수를 적는다", () => {
    const res = Object.fromEntries(STEPS.map(([id]) => [id, { status: "PASS" }]));
    res.S6 = { status: "PASS", source: "manual" }; res.S5 = { status: "PASS", source: "manual" };
    const f = finalize(res, { cfg: { loopback: false } });
    assert.equal(f.verdict, "PASS");
    assert.equal(f.counts.PASS_manual, 2);
    assert.equal(f.counts.PASS_auto, STEPS.length - 2);
    assert.match(f.verdictReason, new RegExp(`자동 ${STEPS.length - 2}건 \\+ 운영자 서약 2건`));
  });
  test("note가 없는 manual은 PASS가 아니다", async () => {
    const { r } = await execute(mockServer(), { manual: { S4: { status: "PASS" }, S12: { status: "PASS" } } });
    assert.equal(byId(r).S4.status, "NOT_RUN");
    assert.equal(byId(r).S12.status, "NOT_RUN");
  });
  test("manual FAIL 뒤의 manual PASS는 반영되지 않는다", async () => {
    const manual = { ...MANUAL_S4, S5: { status: "FAIL", note: "동의 화면 오류(시험용)" }, S6: { status: "PASS", note: "x", observed: { toolResultSeen: true } }, S12: { status: "PASS", note: "x" } };
    const { r } = await execute(mockServer(), { manual });
    assert.equal(byId(r).S5.status, "FAIL");
    assert.match(byId(r).S6.reason, /BLOCKED: S5 FAIL/);
    assert.equal(byId(r).S12.status, "NOT_RUN");
    assert.equal(r.verdict, "HOLD");
    assert.equal(r.stages.tested, "FAIL");
  });
});

describe("오류 처리 (F1-5)", () => {
  test("fetch가 예외를 던져도 stack·비밀 없이 종료 코드 1로 끝난다", () => withFiles({ c: RAW_ON, i: { ...SECRETS, deployedCommits: COMMITS, manual: { S4: null, S5: 5 } } }, async ({ c, i }) => {
    const errs = []; const outs = [];
    const code = await main(["--config", c, "--execute", "--inputs", i], {}, { out: (x) => outs.push(x), err: (x) => errs.push(x) }, async () => { throw new TypeError("boom"); }, { runSmoke: SMOKE_PASS });
    assert.equal(code, 1);
    assert.equal(byId(JSON.parse(outs.join("\n"))).S1.status, "FAIL");
    assert.ok(!errs.concat(outs).join("\n").includes(PASSWORD));
    assert.ok(!errs.concat(outs).join("\n").includes("boom"));
  }));
});

describe("출시 판정", () => {
  const all = (status) => Object.fromEntries(STEPS.map(([id]) => [id, { status }]));
  test("모든 단계 PASS + 비-loopback일 때만 PASS", () => {
    assert.equal(finalize(all("PASS"), { cfg: { loopback: false } }).verdict, "PASS");
    assert.equal(finalize(all("PASS"), { cfg: { loopback: true } }).verdict, "HOLD");
  });
  test("필수 단계는 NOT_RUN 하나라도 있으면 HOLD", () => {
    for (const [id] of STEPS.filter(([x]) => !OPTIONAL_STEPS.has(x))) {
      const r = all("PASS"); r[id] = { status: "NOT_RUN", reason: "x" };
      assert.equal(finalize(r, { cfg: { loopback: false } }).verdict, "HOLD", id);
    }
  });
  test("선택 단계 NOT_RUN은 PASS로 세지 않고 이름을 드러낸다. FAIL이면 HOLD", () => {
    const r = all("PASS"); r.S11 = { status: "NOT_RUN", reason: "x" };
    const f = finalize(r, { cfg: { loopback: false } });
    assert.equal(f.verdict, "PASS"); assert.equal(f.counts.NOT_RUN, 1); assert.deepEqual(f.optionalNotRun, ["S11"]);
    assert.match(f.verdictReason, /미실행: S11/);
    r.S11 = { status: "FAIL" };
    assert.equal(finalize(r, { cfg: { loopback: false } }).verdict, "HOLD");
  });
});
