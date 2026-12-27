// Open Beta E2E 실행기(server/deploy/scripts/open-beta-e2e.mjs) 단위 시험 (RPL-547).
// 네트워크를 호출하지 않는다. 가짜 fetch가 Identity 모의 서버 역할을 한다. 시험 값은 모두 가짜다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough, Writable } from "node:stream";
import { CONFIG_BOUND_STEPS, createPrompter, isSafePath, judgeDeployed, judgeDisconnectProof, judgeManual, Masker, mergeManual, OPTIONAL_STEPS, RESULT_FORMAT, STEPS, buildPlan, finalize, main, render, runE2E, runTokenSteps, TOKEN_REDIRECT_URI, TOKEN_SCOPE, TOKEN_STEPS, validateConfig } from "../deploy/scripts/open-beta-e2e.mjs";
import { createDynamoReadStore } from "../oauth/dynamo-adapter.mjs";
import { createOAuthService } from "../oauth/handler.mjs";
import { createOAuthLambdaHandler } from "../oauth/lambda-entry.mjs";
import { CLAUDE_CALLBACK_URI, MCP_SCOPE } from "../oauth/provider-config.mjs";
import { createAccessVerifier } from "../oauth/verify-access.mjs";
import { createLambdaHandler } from "../src/lambda.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const SCRIPT = fileURLToPath(new URL("../deploy/scripts/open-beta-e2e.mjs", import.meta.url));
const LOGIN_ID = "fake-login-id";
const PASSWORD = "pw-FAKE-0123456789";
const CODE = "code-FAKE-987654";
const EMAIL = "tester-fake@example.test";
const SECRETS = { loginId: LOGIN_ID, email: EMAIL, password: PASSWORD };
// 일반 흐름과 다른 회수·정지 시험 계정(가짜).
const BLOCKED = { loginId: "fake-blocked-id", password: "pw-BLOCKED-0123456789", state: "revoked" };
const ALL_SECRETS = ["AT-SECRET", "RT-SECRET", PASSWORD, CODE, EMAIL, LOGIN_ID, BLOCKED.loginId, BLOCKED.password];
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const COMMITS = { mcp: SHA_A, oauth: SHA_B, identity: SHA_C };
const CV = 3; // OAuth 설정 버전 번호(가짜)
// 정상 해제의 증명 값(모두 가짜). 저장된 해제 시각은 실제 처리 시각(1_800_000_030) + 10초다.
const PROOF = {
  liveGrantsBefore: 1, unusedTokensBefore: 2, readBeforeAt: 1_800_000_000, startedAt: 1_800_000_010, completedAt: 1_800_000_040,
  liveGrantsAfter: 0, unusedTokensAfter: 0, sameGrantAfter: true, grantRevokedAfter: true, disconnectIdChanged: true,
  readAfterAt: 1_800_000_080, grantConsentedAt: 1_799_999_000, recordedDisconnectAt: 1_800_000_040,
};

const RAW = {
  identityOrigin: "http://127.0.0.1:9", // loopback 모의 대상
  feOrigin: "https://fe.example.test",
  accessTokenPath: "data.accessToken",
  errorCodeField: "error",
  refreshCookieName: "rt_cookie",
  notGrantedErrorCode: "not_granted",
  targetCommits: COMMITS,
  alpha: { mcpUrl: "https://mcp.example.test/mcp" },
  allowedHosts: ["127.0.0.1", "fe.example.test", "mcp.example.test"],
  requests: {
    signup: { method: "POST", path: "/t/signup", okStatus: [202], body: { loginId: "${loginId}", email: "${email}", password: "${password}" } },
    verifyRequest: { method: "POST", path: "/t/verify-request", okStatus: [202], body: { loginId: "${loginId}" } },
    verify:{ method: "POST", path: "/t/verify", okStatus: [200], body: { loginId: "${loginId}", code: "${code}" } },
    login: { method: "POST", path: "/t/login", okStatus: [200], body: { loginId: "${loginId}", password: "${password}" } },
    refresh: { method: "POST", path: "/t/refresh", okStatus: [200], body: {} },
    logout: { method: "POST", path: "/t/logout", okStatus: [204], body: {} },
  },
};
const MANUAL_S4 = { S4: { status: "PASS", note: "브라우저 저장소 점검(시험용)", observed: { accessNotInBrowserStorage: true } } };

/** 모의 Identity: 인증 때 이용 자격 부여, 미인증·회수 계정 로그인 거부, 회전·재사용 시 family 폐기, Origin 정확 일치. */
function mockServer(opts = {}) {
  const st = { verified: false, blockedLogins: 0, family: 0, current: null, used: new Set(), seq: 0, calls: [], loggedOut: new Set() };
  const tokenBody = (accessToken) => (opts.accessAtTop ? { accessToken } : { data: { accessToken } }); // 문서 예시는 최상위 필드다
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
      case "/t/signup": return json(opts.signupStatus ?? 202, opts.signupIssuesToken ? { data: { accessToken: "AT-SECRET-signup" } } : {});
      case "/t/verify-request":
        if (opts.verifyRequestStatus) return json(opts.verifyRequestStatus, {});
        if (opts.verifyRequestIssuesToken) return json(202, { data: { accessToken: "AT-SECRET-vr" } });
        if (opts.exposeCodeOnRequest) return json(202, { code: CODE });
        st.mailSent = true; return json(202, {});
      case "/t/verify":
        if (!st.mailSent) return json(400, { error: "no_mail_requested" });
        return JSON.parse(init.body).code === CODE ? (st.verified = true, json(200, {})) : json(400, { error: "invalid_code" });
      case "/t/login":
        if (JSON.parse(init.body).loginId === BLOCKED.loginId) {
          st.blockedLogins += 1;
          return opts.blockedLoginWorks ? json(200, { data: { accessToken: "AT-SECRET-blocked" } }) : json(opts.blockedStatus ?? 403, { error: opts.blockedCode ?? opts.notGrantedCode ?? "not_granted" });
        }
        if (!st.verified && !opts.issueBeforeVerify) return json(opts.unverifiedStatus ?? 401, { error: "unauthenticated" });
        if (st.verified && opts.requiresApproval) return json(403, { error: "not_granted" });
        st.family += 1; st.current = newRt();
        return json(200, tokenBody(`AT-SECRET-${st.seq}`), [cookieHeader(st.current)]);
      case "/t/refresh": {
        if (originBad(hd.origin)) return json(403, { error: "origin_denied" });
        if (st.used.has(cookie) && opts.reuseStatus) return json(opts.reuseStatus, { error: "x" });
        if (!cookie || st.loggedOut.has(cookie) || (st.used.has(cookie) && !opts.noFamilyRevoke)) { st.current = null; return json(401, { error: "invalid_grant" }); }
        if (cookie !== st.current) return json(401, { error: "invalid_grant" });
        st.used.add(cookie); st.current = newRt();
        return json(200, tokenBody(`AT-SECRET-${st.seq}`), [cookieHeader(st.current), ["cache-control", "no-store"]]);
      }
      case "/t/logout":
        if (originBad(hd.origin)) return json(403, { error: "origin_denied" });
        st.loggedOut.add(cookie); st.current = null;
        return json(opts.logoutStatus ?? 204, null, [["cache-control", "no-store"]]);
      default: return json(404, null);
    }
  };
  return { fetch, st };
}

const SMOKE_PASS = async () => [{ step: "x", status: "PASS" }];
const RAW_ON = { ...RAW, alpha: { ...RAW.alpha, expectFlag: "on" } };
const cfgOf = (raw = RAW_ON) => validateConfig(raw);
/** 사람 입력 흉내. 인증 코드와 실제 메일 서약만 답한다. */
const human = ({ code = CODE, attest = true } = {}) => async (kind) => {
  if (kind === "code") return code ?? undefined;
  if (kind === "sesReal") return attest ? "yes" : "no";
  return undefined;
};
async function execute(srv, { code = CODE, attest = true, manual = MANUAL_S4, raw = RAW_ON, ...rest } = {}) {
  const masker = new Masker();
  const r = await runE2E(cfgOf(raw), {
    fetch: srv.fetch, masker, secrets: SECRETS, runSmoke: SMOKE_PASS, deployedCommits: COMMITS,
    getHumanInput: human({ code, attest }), manual, blockedAccount: BLOCKED, ...rest,
  });
  return { r, masker, text: render(r, masker) };
}
const byId = (r) => Object.fromEntries(r.steps.map((s) => [s.id, s]));

function withFiles(files, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "obe-"));
  const paths = {};
  // 입력 파일에는 비밀번호가 들어갈 수 있으므로 본인만 읽도록 만든다(실행기는 넓은 권한이면 멈춘다).
  for (const [name, value] of Object.entries(files)) { paths[name] = path.join(dir, `${name}.json`); writeFileSync(paths[name], JSON.stringify(value), { mode: 0o600 }); }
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
    assert.equal(r.missing.filter((m) => m.startsWith("targetCommits.")).length, 3);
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
    assert.equal(judgeDeployed(COMMITS, { ...COMMITS, mcp: SHA_B }).status, "FAIL");
    assert.equal(judgeDeployed(COMMITS, { mcp: SHA_A }).status, "NOT_RUN");
    assert.equal(judgeDeployed(COMMITS, undefined).status, "NOT_RUN");
  });
  for (const [name, deployedCommits, status] of [["다르면", { ...COMMITS, mcp: SHA_B }, "FAIL"], ["Identity만 다르면", { ...COMMITS, identity: SHA_A }, "FAIL"], ["Identity만 모르면", { mcp: SHA_A, oauth: SHA_B }, "NOT_RUN"], ["모르면", undefined, "NOT_RUN"]]) {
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
    for (const id of ["V0", "S0", "S1", "S2", "S3", "S7-W", "S8-W", "S9a", "S9", "S13-L"]) assert.equal(s[id].status, "PASS", id);
    // S4는 HTTP만으로는 PASS가 아니다. 브라우저 저장소 점검은 --merge에서만 받는다(리뷰 r1 MAJOR-1).
    assert.equal(s.S4.status, "NOT_RUN"); assert.match(s.S4.reason, /--merge/);
    for (const id of ["S3a", "S5", "S6", "S7-M", "S8-M", "S10", "S13-C", "S12", ...OPTIONAL_STEPS]) assert.equal(s[id].status, "NOT_RUN", id);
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
    return withFiles({ c: RAW_ON, i: { ...SECRETS, code: CODE, deployedCommits: COMMITS, manual: MANUAL_S4 } }, async ({ c, i }) => {
      const out = [];
      const code = await main(["--config", c, "--execute", "--inputs", i], {}, { out: (s) => out.push(s), err: () => {} }, srv.fetch, { runSmoke: SMOKE_PASS, getHumanInput: human() });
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
    for (const id of ["S3", "S4", "S7-W", "S8-W", "S9", "S13-L"]) assert.equal(s[id].status, "NOT_RUN", id);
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
      for (const id of ["S1", "S2", "S3", "S4", "S9", "S13-L"]) { assert.equal(byId(r)[id].status, "NOT_RUN", id); assert.match(byId(r)[id].reason, /BLOCKED: S0 PASS 아님/); }
      assert.equal(srv.st.calls.length, 0);
    }
  });
});

describe("Open Beta 일반 흐름: 이메일 인증만으로 이용한다 (S1·S3·S4)", () => {
  test("인증 직후 운영자 입력 없이 로그인되고, 사람에게는 코드와 실제 메일인지만 묻는다", async () => {
    const srv = mockServer(); const asked = []; const answer = human();
    const { r } = await execute(srv, { getHumanInput: async (kind) => { asked.push(kind); return answer(kind); } });
    assert.deepEqual(asked, ["code", "sesReal"]);
    assert.equal(byId(r).S4.httpPassed, true);
    const verifyAt = srv.st.calls.indexOf("POST /t/verify");
    assert.equal(srv.st.calls[verifyAt + 1], "POST /t/login");
    for (const old of ["S3b", "S3c", "S3d"]) assert.ok(!STEPS.some(([id]) => id === old), old);
  });
  test("인증 뒤에도 승인을 요구하는 옛 Identity면 S4 FAIL이고 뒤 단계는 막힌다", async () => {
    const srv = mockServer({ requiresApproval: true });
    const { r } = await execute(srv);
    assert.equal(byId(r).S4.status, "FAIL"); assert.match(byId(r).S4.reason, /이용 자격이 없다고 거부됨/);
    assert.match(byId(r)["S13-L"].reason, /BLOCKED: S4 FAIL/);
    assert.ok(!srv.st.calls.includes("POST /t/refresh"));
    assert.equal(r.verdict, "HOLD");
  });
  test("가입 응답이 토큰을 주면 S1 FAIL", async () => {
    assert.equal(byId((await execute(mockServer({ signupIssuesToken: true }))).r).S1.status, "FAIL");
  });
});

describe("회수·정지된 계정의 거부 (S13-L·S13-C)", () => {
  const login = async (opts, blockedAccount = BLOCKED) => byId((await execute(mockServer(opts), { blockedAccount })).r)["S13-L"];
  test("회수·정지된 별도 계정이 권한 없음으로 거부되면 PASS이고 계정 값은 출력에 없다", async () => {
    for (const state of ["revoked", "suspended"]) {
      const { r, text } = await execute(mockServer(), { blockedAccount: { ...BLOCKED, state } });
      assert.equal(byId(r)["S13-L"].status, "PASS"); assert.equal(byId(r)["S13-L"].evidence.accountStateReportedByOperator, state);
      assert.equal(byId(r)["S13-L"].source, "auto+manual"); assert.ok(r.counts.PASS_manual >= 1);
      for (const v of ALL_SECRETS) assert.ok(!text.includes(v), "비밀값이 출력에 있다");
    }
  });
  test("로그인되면 FAIL이다", async () => {
    assert.equal((await login({ blockedLoginWorks: true })).status, "FAIL");
  });
  test("다른 오류나 장애는 회수·정지의 증거가 아니라 NOT_RUN이다", async () => {
    assert.equal((await login({ blockedCode: "unauthenticated" })).status, "NOT_RUN");
    assert.equal((await login({ blockedStatus: 503 })).status, "NOT_RUN");
  });
  test("계정이 없거나 형식이 다르거나 일반 흐름의 계정이면 로그인하지 않고 NOT_RUN이다", async () => {
    for (const account of [undefined, null, {}, { ...BLOCKED, state: "granted" }, { ...BLOCKED, password: "" }, { ...BLOCKED, loginId: LOGIN_ID }, { ...BLOCKED, loginId: LOGIN_ID.toUpperCase() }]) {
      const srv = mockServer();
      const { r } = await execute(srv, { blockedAccount: account });
      assert.equal(byId(r)["S13-L"].status, "NOT_RUN"); assert.equal(srv.st.blockedLogins, 0);
      assert.equal(byId(r).S9.status, "PASS"); // 일반 흐름은 막지 않는다
    }
  });
  test("S13-C는 전제와 네 관찰이 모두 있어야 PASS다", () => {
    const m = MANUAL_HUMAN["S13-C"];
    assert.equal(judgeManual("S13-C", m, PREREQ_ON).status, "PASS");
    assert.match(judgeManual("S13-C", m, {}).reason, /blockedAccountReady/);
    for (const k of Object.keys(m.observed)) assert.equal(judgeManual("S13-C", { ...m, observed: { ...m.observed, [k]: false } }, PREREQ_ON).status, "NOT_RUN", k);
  });
  test("나머지가 모두 PASS여도 S13-L이나 S13-C가 NOT_RUN이면 HOLD다", () => {
    for (const id of ["S13-L", "S13-C"]) {
      assert.ok(!OPTIONAL_STEPS.has(id), id);
      const res = Object.fromEntries(STEPS.map(([x]) => [x, { status: x === id ? "NOT_RUN" : "PASS" }]));
      const f = finalize(res, { cfg: { loopback: false }, configVersion: CV });
      assert.equal(f.verdict, "HOLD", id); assert.equal(f.stages.tested, "NOT_RUN", id); assert.ok(!f.optionalNotRun.includes(id));
    }
  });
  test("S13-L이 NOT_RUN이면 합치기의 사람 입력으로 PASS가 되지 않는다", async () => {
    const prior = JSON.parse((await execute(mockServer(), { blockedAccount: undefined })).text);
    const merged = mergeManual({ ...prior, loopback: false }, { deployedCommits: COMMITS, oauthConfigVersion: CV, prerequisites: PREREQ_ON, manual: { ...MANUAL_HUMAN, "S13-L": { status: "PASS", note: "x" } } });
    assert.equal(byId(merged)["S13-L"].status, "NOT_RUN"); assert.equal(merged.verdict, "HOLD");
  });
});

describe("M1 회귀: Identity 배포 버전도 필수다", () => {
  const noIdentity = { mcp: SHA_A, oauth: SHA_B };
  test("설정에 identity가 없으면 누락이고 V0은 PASS가 아니다", () => {
    assert.ok(validateConfig({ ...RAW, targetCommits: noIdentity }).missing.some((m) => m.startsWith("targetCommits.identity")));
    assert.equal(judgeDeployed(noIdentity, noIdentity).status, "NOT_RUN");
  });
  test("앞 결과나 합치기 입력에서 identity가 빠지거나 다르면 합치지 않는다", async () => {
    const prior = JSON.parse((await execute(mockServer())).text);
    const old = { ...prior, target: { ...prior.target, commits: noIdentity } };
    const input = (deployedCommits) => ({ deployedCommits, oauthConfigVersion: CV });
    assert.doesNotThrow(() => mergeManual(prior, input(COMMITS)));
    for (const [name, p, deployed] of [["앞 결과에 없음", old, COMMITS], ["둘 다 없음", old, noIdentity], ["입력에 없음", prior, noIdentity], ["입력이 다름", prior, { ...COMMITS, identity: SHA_A }]]) {
      assert.throws(() => mergeManual(p, input(deployed)), /identity/, name);
    }
  });
});

describe("OAuth 설정 버전 번호: S5 이후는 한 배포에서만 합쳐진다", () => {
  const priorOf = async () => JSON.parse((await execute(mockServer())).text);
  const input = (extra = {}) => ({ deployedCommits: COMMITS, oauthConfigVersion: CV, prerequisites: PREREQ_ON, manual: MANUAL_HUMAN, ...extra });
  const BOUND = ["S4a", "S5", "S6", "S10", "S13-C"];
  test("번호가 없거나 정수가 아니면 S4a·S5 이후는 NOT_RUN이고, 넣은 값은 출력에 없다", async () => {
    const prior = await priorOf(); const hash = "f".repeat(64);
    assert.equal(prior.oauthConfigVersion, null);
    for (const v of [undefined, null, 0, "3", 1.5, 1_000_000, hash]) {
      const r = mergeManual(prior, input({ oauthConfigVersion: v }));
      for (const id of BOUND) assert.equal(byId(r)[id].status, "NOT_RUN", `${id} ${v}`);
      assert.equal(byId(r).S4.status, "PASS"); assert.equal(r.oauthConfigVersion, null);
      assert.ok(!JSON.stringify(r).includes(hash));
    }
  });
  test("단계를 본 번호가 이번 번호와 다르거나 없으면 그 단계는 NOT_RUN이다", async () => {
    const prior = await priorOf();
    for (const configVersion of [CV - 1, undefined, "f".repeat(64)]) {
      const r = mergeManual(prior, input({ manual: { ...MANUAL_HUMAN, S5: { ...MANUAL_HUMAN.S5, configVersion } } }));
      assert.equal(byId(r).S5.status, "NOT_RUN"); assert.match(byId(r).S5.reason, /설정 버전 번호/);
      assert.equal(byId(r).S6.status, "PASS"); assert.ok(!JSON.stringify(r).includes("ffff"));
    }
  });
  test("번호가 적힌 결과에 다른 번호나 번호 없는 입력을 합치지 않는다", async () => {
    const once = mergeManual(await priorOf(), input());
    assert.equal(once.oauthConfigVersion, CV);
    assert.doesNotThrow(() => mergeManual(once, input()));
    for (const v of [CV + 1, undefined]) {
      assert.throws(() => mergeManual(once, input({ oauthConfigVersion: v })), /설정 버전 번호/);
      await assert.rejects(() => runTokenSteps(cfgOf({ ...RAW_ON, alpha: { ...RAW_ON.alpha, oauthUrl: "https://mcp.example.test" } }), {
        prior: { ...once, target: { ...once.target, origins: { ...once.target.origins, oauth: "https://mcp.example.test" } } },
        oauthConfigVersion: v, fetch: async () => assert.fail("호출하지 않는다"),
      }), /설정 버전 번호/);
    }
  });
  test("S4a는 필수이고 로그와 쓰기 0건을 모두 봐야 PASS다", () => {
    assert.ok(!OPTIONAL_STEPS.has("S4a"));
    const ids = STEPS.map(([id]) => id); assert.equal(ids.indexOf("S4a"), ids.indexOf("S4") + 1); assert.equal(ids.indexOf("S5"), ids.indexOf("S4a") + 1);
    const m = MANUAL_HUMAN.S4a;
    assert.equal(judgeManual("S4a", m, PREREQ_ON).status, "PASS");
    for (const k of Object.keys(m.observed)) assert.equal(judgeManual("S4a", { ...m, observed: { ...m.observed, [k]: false } }, PREREQ_ON).status, "NOT_RUN", k);
  });
  test("모든 토큰 단계와 앱 단계가 번호에 묶이고, 번호 없이는 PASS 판정이 없다", () => {
    for (const id of [...TOKEN_STEPS, ...OPTIONAL_STEPS, ...BOUND, "S5b"]) assert.ok(CONFIG_BOUND_STEPS.has(id), id);
    const all = Object.fromEntries(STEPS.map(([id]) => [id, { status: "PASS" }]));
    assert.equal(finalize(all, { cfg: { loopback: false }, configVersion: CV }).verdict, "PASS");
    assert.equal(finalize(all, { cfg: { loopback: false } }).verdict, "HOLD");
  });
});

describe("옛 형식의 결과 파일은 새 기준으로 합쳐지지 않는다", () => {
  const allPass = () => ({ ...finalize(Object.fromEntries(STEPS.map(([id]) => [id, { status: "PASS" }])), { cfg: { loopback: false }, configVersion: CV, target: { commits: COMMITS } }) });
  test("현재 형식만 받는다. 형식 표시가 없거나 다르거나 승인 단계가 든 결과는 거부한다", async () => {
    const now = allPass();
    assert.equal(now.format, RESULT_FORMAT);
    assert.doesNotThrow(() => mergeManual(now, { deployedCommits: COMMITS, oauthConfigVersion: CV }));
    const noFormat = { ...now }; delete noFormat.format;
    const oldSteps = now.steps.filter((x) => !x.id.startsWith("S13")).flatMap((x) => (x.id === "S4" ? ["S3b", "S3c", "S3d"].map((id) => ({ id, title: "x", status: "PASS" })).concat(x) : [x]));
    for (const [name, prior] of Object.entries({ noFormat, other: { ...now, format: "open-beta-1" }, old: { ...noFormat, steps: oldSteps }, relabeled: { ...now, steps: oldSteps } })) {
      assert.throws(() => mergeManual(prior, { deployedCommits: COMMITS }), /이 실행기의 결과가 아니다/, name);
      await withFiles({ p: prior, i: { deployedCommits: COMMITS }, c: RAW_ON }, async ({ p, i }) => {
        assert.equal(await main(["--merge", p, "--inputs", i], {}, { out: () => assert.fail("결과를 내지 않는다"), err: () => {} }), 1, name);
      });
      await assert.rejects(() => runTokenSteps(cfgOf(), { prior, fetch: async () => assert.fail("호출하지 않는다") }), /이 실행기의 결과가 아니다/, name);
    }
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
      const m = { status: "PASS", note: "x", observed, disconnectProof: PROOF };
      assert.equal(judgeManual(id, m, {}).status, "NOT_RUN", id);
      assert.match(judgeManual(id, m, {}).reason, new RegExp(pre));
      assert.equal(judgeManual(id, m, { [pre]: true }).status, "PASS", id);
    }
  });
  test("해제 증명이 있어도 앱에서 거부를 보지 않았으면 PASS가 아니다", () => {
    const m = { status: "PASS", note: "x", observed: seen("toolWorkedJustBefore", "completedShown"), disconnectProof: PROOF };
    const r = judgeManual("S10", m, { disconnectEnabled: true });
    assert.equal(r.status, "NOT_RUN"); assert.match(r.reason, /accessDenied/);
    assert.equal(r.parts.accessBlocked.status, "NOT_RUN"); assert.equal(r.parts.disconnectProof.status, "PASS");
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
    const r = mergeManual(prior, { deployedCommits: COMMITS, oauthConfigVersion: CV, manual: { ...MANUAL_S4, S6: { status: "PASS", note: "x", configVersion: CV, observed: { toolResultSeen: true } } } });
    const s = byId(r);
    assert.equal(s.S4.status, "PASS"); assert.equal(s.S4.source, "auto+manual");
    assert.equal(s.S6.status, "PASS");
    assert.deepEqual(s["S7-W"], byId(prior)["S7-W"]);
    assert.equal(r.verdict, "HOLD"); // 모의 결과는 합쳐도 HOLD
    assert.match(r.verdictReason, /loopback/);
  });
  test("실행되지 않은 자동 단계는 사람 입력으로 PASS가 되지 않는다", async () => {
    const prior = JSON.parse((await execute(mockServer(), { code: null })).text);
    const manual = Object.fromEntries(STEPS.map(([id]) => [id, { status: "PASS", note: "x" }]));
    const s = byId(mergeManual(prior, { deployedCommits: COMMITS, manual }));
    for (const id of ["S3", "S4", "S7-W", "S9", "S13-L"]) assert.equal(s[id].status, "NOT_RUN", id);
  });
  test("dry-run 결과나 다른 파일은 거부한다", () => {
    assert.throws(() => mergeManual(buildPlan(cfgOf()), {}));
    assert.throws(() => mergeManual({ mode: "execute", steps: [] }, {}));
  });
  test("CLI --merge는 네트워크를 호출하지 않는다", async () => {
    const prior = JSON.parse((await execute(mockServer())).text);
    await withFiles({ p: prior, i: { deployedCommits: COMMITS, manual: MANUAL_S4 } }, async ({ p, i }) => {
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
    const f = finalize(res, { cfg: { loopback: false }, configVersion: CV });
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
    assert.equal(finalize(all("PASS"), { cfg: { loopback: false }, configVersion: CV }).verdict, "PASS");
    assert.equal(finalize(all("PASS"), { cfg: { loopback: true } }).verdict, "HOLD");
  });
  test("필수 단계는 NOT_RUN 하나라도 있으면 HOLD", () => {
    for (const [id] of STEPS.filter(([x]) => !OPTIONAL_STEPS.has(x))) {
      const r = all("PASS"); r[id] = { status: "NOT_RUN", reason: "x" };
      assert.equal(finalize(r, { cfg: { loopback: false }, configVersion: CV }).verdict, "HOLD", id);
    }
  });
  test("선택 단계 NOT_RUN은 PASS로 세지 않고 이름을 드러낸다. FAIL이면 HOLD", () => {
    const r = all("PASS"); r.S11 = { status: "NOT_RUN", reason: "x" };
    const f = finalize(r, { cfg: { loopback: false }, configVersion: CV });
    assert.equal(f.verdict, "PASS"); assert.equal(f.counts.NOT_RUN, 1); assert.deepEqual(f.optionalNotRun, ["S11"]);
    assert.match(f.verdictReason, /미실행: S11/);
    r.S11 = { status: "FAIL" };
    assert.equal(finalize(r, { cfg: { loopback: false }, configVersion: CV }).verdict, "HOLD");
  });
});

// ---------- 리뷰 r1 지적 회귀 (RPL-547) ----------

const MANUAL_HUMAN = {
  ...MANUAL_S4,
  S4a: { status: "PASS", configVersion: CV, note: "목록 밖 거부 로그 확인", observed: { separateAccountUsed: true, notAllowedLogSeen: true, noWritesConfirmed: true } },
  S5: { status: "PASS", configVersion: CV, note: "연결됨", observed: { appConnected: true, toolsListed: true } },
  S6: { status: "PASS", configVersion: CV, note: "도구 결과", observed: { toolResultSeen: true } },
  S10: { status: "PASS", configVersion: CV, note: "해제 완료", observed: { toolWorkedJustBefore: true, completedShown: true, accessDenied: true }, disconnectProof: PROOF },
  "S13-C": { status: "PASS", configVersion: CV, note: "이용 자격 없음 안내", observed: { separateAccountUsed: true, workedBeforeBlock: true, accessDeniedShown: true, appNotConnected: true } },
};
const HUMAN_IDS = ["S4", "S4a", "S5", "S6", "S10", "S13-C"];
const PREREQ_ON = { disconnectEnabled: true, blockedAccountReady: true };

describe("MAJOR-1 회귀: --execute는 사람 단계를 PASS로 받지 않고 --merge에서만 PASS가 된다", () => {
  test("미리 채운 manual로 --execute하면 사람 단계와 activated.disconnect가 PASS가 아니다", async () => {
    const { r, text } = await execute(mockServer(), { manual: MANUAL_HUMAN, prerequisites: PREREQ_ON });
    const s = byId(r);
    for (const id of HUMAN_IDS) {
      assert.notEqual(s[id].status, "PASS", id);
      assert.equal(s[id].status, "NOT_RUN", id);
      assert.match(s[id].reason, /--merge/, id);
    }
    assert.notEqual(r.stages.activated.disconnect, "PASS");
    assert.equal(r.stages.activated.disconnect, "NOT_RUN");
    assert.equal(r.verdict, "HOLD");
    assert.ok(!text.includes(PASSWORD));
  });
  test("같은 manual을 --merge로 합치면 사람 단계가 PASS가 되고 해제 단계도 PASS가 된다", async () => {
    const { text } = await execute(mockServer(), { manual: MANUAL_HUMAN, prerequisites: PREREQ_ON });
    const merged = mergeManual(JSON.parse(text), { deployedCommits: COMMITS, oauthConfigVersion: CV, manual: MANUAL_HUMAN, prerequisites: PREREQ_ON });
    const s = byId(merged);
    for (const id of HUMAN_IDS) assert.equal(s[id].status, "PASS", id);
    assert.equal(merged.stages.activated.disconnect, "PASS");
    assert.equal(merged.verdict, "HOLD"); // 모의 대상은 합쳐도 HOLD
  });
  test("manual FAIL은 --execute에서도 그대로 FAIL이다", async () => {
    const { r } = await execute(mockServer(), { manual: { ...MANUAL_S4, S5: { status: "FAIL", note: "동의 화면 오류" } } });
    assert.equal(byId(r).S5.status, "FAIL");
  });
  test("S4 브라우저 점검은 --execute에서 PASS가 아니고 --merge에서 PASS가 된다", async () => {
    const { text } = await execute(mockServer(), { manual: MANUAL_S4 });
    assert.equal(byId(JSON.parse(text)).S4.status, "NOT_RUN");
    const merged = mergeManual(JSON.parse(text), { deployedCommits: COMMITS, manual: MANUAL_S4 });
    assert.equal(byId(merged).S4.status, "PASS");
    assert.equal(byId(merged).S4.source, "auto+manual");
  });
});

describe("MINOR-3 회귀: 관찰 항목이 없는 사람 단계는 메모만으로 PASS가 되지 않는다", () => {
  for (const id of ["S3a", "S5a", "S5b", "S7-M", "S8-M", "S8a-W", "S8a-M", "S8b", "S10a", "S12"]) {
    test(`${id}은 관찰 항목 없이 PASS로 받지 않는다`, () => {
      assert.equal(judgeManual(id, { status: "PASS", note: "503" }, {}).status, "NOT_RUN");
    });
  }
  test("S10은 접근 차단만 있고 해제 증명이 없으면 PASS가 아니다", () => {
    const observed = { toolWorkedJustBefore: true, completedShown: true, accessDenied: true };
    const r = judgeManual("S10", { status: "PASS", note: "x", observed }, PREREQ_ON);
    assert.equal(r.status, "NOT_RUN"); assert.match(r.reason, /해제 증명 값 없음/);
    assert.equal(r.parts.accessBlocked.status, "PASS"); assert.equal(r.parts.disconnectProof.status, "NOT_RUN");
  });
  test("관찰 항목을 모두 적으면 PASS다", () => {
    const m = { status: "PASS", note: "x", observed: { tamperedAccessRejected401: true } };
    assert.equal(judgeManual("S5a", m, {}).status, "PASS");
  });
  test("S4 브라우저 점검도 관찰 항목(accessNotInBrowserStorage) 없이는 PASS가 아니다", async () => {
    const { text } = await execute(mockServer(), { manual: {} });
    const merged = mergeManual(JSON.parse(text), { deployedCommits: COMMITS, manual: { S4: { status: "PASS", note: "x" } } });
    assert.equal(byId(merged).S4.status, "NOT_RUN");
  });
});

describe("MINOR-1 회귀: 인증 메일 요청 단계(verifyRequest)가 코드 입력 전에 호출된다", () => {
  test("정상 흐름은 로그인 거부 뒤 인증 메일 요청, 그 뒤 코드 확인 순서로 호출되고 S3이 PASS다", async () => {
    const srv = mockServer();
    const { r } = await execute(srv);
    assert.equal(byId(r).S3.status, "PASS");
    const calls = srv.st.calls;
    assert.ok(calls.indexOf("POST /t/verify-request") > calls.indexOf("POST /t/login"), "S2 뒤");
    assert.ok(calls.indexOf("POST /t/verify-request") < calls.indexOf("POST /t/verify"), "코드 확인 전");
  });
  test("인증 메일 요청이 기대 상태가 아니면 S3 FAIL이고 코드 확인을 호출하지 않는다", async () => {
    const srv = mockServer({ verifyRequestStatus: 503 });
    const { r } = await execute(srv);
    assert.equal(byId(r).S3.status, "FAIL");
    assert.ok(!srv.st.calls.includes("POST /t/verify"));
  });
  test("인증 메일 요청 응답이 세션을 주면 S3 FAIL", async () => {
    assert.equal(byId((await execute(mockServer({ verifyRequestIssuesToken: true }))).r).S3.status, "FAIL");
  });
  test("인증 메일 요청 응답에 코드 필드가 있으면 S3 FAIL이고 값을 출력하지 않는다", async () => {
    const { r, text } = await execute(mockServer({ exposeCodeOnRequest: true }));
    assert.equal(byId(r).S3.status, "FAIL");
    assert.ok(!text.includes(CODE));
  });
});

describe("MINOR-4 회귀: 요청 대상 호스트는 allowedHosts에 있어야 한다", () => {
  test("allowedHosts가 없으면 누락이다", () => {
    const raw = structuredClone(RAW); delete raw.allowedHosts;
    assert.ok(validateConfig(raw).missing.includes("allowedHosts"));
  });
  test("identityOrigin 호스트가 목록에 없으면 누락이다", () => {
    const raw = { ...RAW, allowedHosts: ["fe.example.test", "mcp.example.test"] };
    assert.ok(validateConfig(raw).missing.some((m) => m.includes("identityOrigin")));
  });
  test("alpha.mcpUrl 호스트가 목록에 없으면 누락이다", () => {
    const raw = { ...RAW, allowedHosts: ["127.0.0.1", "fe.example.test"] };
    assert.ok(validateConfig(raw).missing.some((m) => m.includes("alpha.mcpUrl")));
  });
  test("모든 대상이 목록에 있으면 설정 검사를 통과한다", () => {
    assert.equal(validateConfig(RAW).ok, true);
  });
});

describe("MINOR-5 회귀: 넓은 권한의 입력 파일(비밀번호 포함)은 읽지 않는다", () => {
  test("그룹·기타 읽기 권한이 있으면 --execute는 호출 없이 멈춘다", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "obe-perm-"));
    try {
      const c = path.join(dir, "c.json"); const i = path.join(dir, "i.json");
      writeFileSync(c, JSON.stringify(RAW_ON)); writeFileSync(i, JSON.stringify({ ...SECRETS, deployedCommits: COMMITS }));
      chmodSync(i, 0o644);
      let called = 0; const errs = [];
      const code = await main(["--config", c, "--execute", "--inputs", i], {}, { out: () => {}, err: (s) => errs.push(s) }, async () => { called += 1; });
      assert.equal(code, 1); assert.equal(called, 0);
      assert.match(errs.join("\n"), /chmod 600/);
      assert.ok(!errs.join("\n").includes(PASSWORD));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// ---------- 2차 지적 (RPL-547 r2): 실제 메일 서약·문서 예시 회귀·S8a 관찰 ----------

describe("실제 메일 서약 (A): 사람이 yes라고 답해야만 코드를 제출한다", () => {
  test("아니오(기본)면 코드를 제출하지 않고 S3은 NOT_RUN이다", async () => {
    const srv = mockServer();
    const { r } = await execute(srv, { attest: false });
    assert.equal(byId(r).S3.status, "NOT_RUN");
    assert.match(byId(r).S3.reason, /SES/);
    assert.ok(!srv.st.calls.includes("POST /t/verify"));
  });
  test("입력 파일의 sesRealPathConfirmed는 더 이상 서약으로 쓰이지 않는다", () => withFiles({ c: RAW_ON, i: { ...SECRETS, code: CODE, deployedCommits: COMMITS, sesRealPathConfirmed: true } }, async ({ c, i }) => {
    const srv = mockServer(); let asked = [];
    const code = await main(["--config", c, "--execute", "--inputs", i], {}, { out: () => {}, err: () => {} }, srv.fetch, {
      runSmoke: SMOKE_PASS,
      getHumanInput: async (kind) => { asked.push(kind); return kind === "code" ? CODE : undefined; },
    });
    assert.equal(code, 1);
    assert.ok(asked.includes("sesReal"));
    assert.ok(!srv.st.calls.includes("POST /t/verify"));
  }));
});

describe("문서 예시 회귀 (A): 실행용 예시 JSON을 그대로 읽어 인증 직후 로그인까지 간다", () => {
  const DOC = readFileSync(fileURLToPath(new URL("../deploy/open-beta-e2e.md", import.meta.url)), "utf8");
  const docBlockAfter = (anchor) => {
    const at = DOC.indexOf(anchor);
    assert.ok(at >= 0, `문서에 "${anchor}" 절이 없다`);
    const start = DOC.indexOf("```\n", at);
    const end = DOC.indexOf("\n```", start + 4);
    assert.ok(start >= 0 && end > start, `"${anchor}" 아래 예시 블록이 없다`);
    return DOC.slice(start + 4, end);
  };
  const FAKE_HOSTS = ["127.0.0.1", "fe.example.test", "mcp.example.test", "mcp.example.test"]; // 문서 allowedHosts 순서
  const SHA_FOR = COMMITS;
  const PATH_FOR = { verifyRequest: "/t/verify-request" };
  const FAKE_VALUE = { loginId: LOGIN_ID, email: EMAIL, password: PASSWORD };
  /** 문서의 자리표시자(<...>, "...")만 가짜 값으로 바꾼다. 알 수 없는 자리표시자는 그대로 둬서 설정 검사가 실패하게 한다. */
  const fillDoc = (node, p = []) => {
    const key = p[p.length - 1] ?? ""; const parent = p[p.length - 2] ?? "";
    if (typeof node === "string") {
      if (node === "...") return (parent === "blockedAccount" ? BLOCKED[key] : undefined) ?? FAKE_VALUE[key] ?? node;
      if (!/^<.*>$/.test(node)) return node;
      if (parent === "targetCommits" || parent === "deployedCommits") return SHA_FOR[key] ?? node;
      if (parent === "allowedHosts") return FAKE_HOSTS[Number(key)] ?? node;
      if (key === "identityOrigin") return "http://127.0.0.1:9";
      if (key === "feOrigin") return "https://fe.example.test";
      if (key === "refreshCookieName") return "rt_cookie";
      if (key === "mcpUrl") return "https://mcp.example.test/mcp";
      if (key === "oauthUrl") return "https://mcp.example.test/oauth";
      if (key === "path") return PATH_FOR[parent] ?? `/t/${parent}`;
      return node;
    }
    if (Array.isArray(node)) return node.map((v, i) => fillDoc(v, [...p, String(i)]));
    if (node && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, fillDoc(v, [...p, k])]));
    return node;
  };

  test("문서 설정이 실행기 검사를 통과하고, 실행용 입력에 사람 단계·sesRealPathConfirmed가 없다", () => {
    const cfgDoc = fillDoc(JSON.parse(docBlockAfter("설정 파일. Identity 값은")));
    const cfg = validateConfig(cfgDoc);
    assert.equal(cfg.ok, true, `문서 설정이 실행기와 어긋남: ${cfg.missing.join(", ")}`);
    const inputDoc = JSON.parse(docBlockAfter("실행용 입력(`--execute --inputs`)"));
    assert.equal("manual" in inputDoc, false);
    assert.equal("sesRealPathConfirmed" in inputDoc, false);
    const mergeDoc = JSON.parse(docBlockAfter("합치기용 입력(`--merge"));
    assert.deepEqual(Object.keys(mergeDoc.blockedAccount), ["loginId", "password", "state"]); // 메모의 ID를 가리려면 합칠 때도 필요하다
    assert.ok("oauthConfigVersion" in mergeDoc);
    for (const [id, m] of Object.entries(mergeDoc.manual)) assert.equal("configVersion" in m, CONFIG_BOUND_STEPS.has(id), id);
  });

  test("문서 예시를 그대로 --execute로 돌리면 code·sesReal만 묻고 로그인과 회수 계정 거부까지 간다", () => {
    const cfgDoc = fillDoc(JSON.parse(docBlockAfter("설정 파일. Identity 값은")));
    const inputDoc = fillDoc(JSON.parse(docBlockAfter("실행용 입력(`--execute --inputs`)")));
    // 문서의 상태 코드(가입 201, 로그아웃 200)대로 모의 서버가 응답한다. 어긋나면 S1·S9가 FAIL로 드러난다.
    const srv = mockServer({ signupStatus: 201, logoutStatus: 200, notGrantedCode: "DEV_AI_NOT_GRANTED", accessAtTop: true });
    const asked = [];
    return withFiles({ c: cfgDoc, i: inputDoc }, async ({ c, i }) => {
      const out = [];
      const code = await main(["--config", c, "--execute", "--inputs", i], {}, { out: (s) => out.push(s), err: () => {} }, srv.fetch, {
        runSmoke: SMOKE_PASS,
        getHumanInput: async (kind) => {
          asked.push(kind);
          if (kind === "code") return CODE;
          if (kind === "sesReal") return "yes";
          return undefined;
        },
      });
      assert.equal(code, 1); // 모의 대상은 HOLD
      const res = JSON.parse(out.join("\n"));
      assert.equal(byId(res).S1.status, "PASS", "S1 가입 상태 코드가 문서와 어긋남");
      assert.equal(byId(res).S3.status, "PASS");
      assert.deepEqual(asked, ["code", "sesReal"], "코드 입력 뒤 실제 메일 질문만 한다");
      assert.equal(byId(res).S4.httpPassed, true); assert.equal(byId(res).S9.status, "PASS");
      assert.equal(byId(res)["S13-L"].status, "PASS", byId(res)["S13-L"].reason);
    });
  });
});

// ---------- 입력 리더 (BLOCKER-1, RPL-547 r3) ----------

describe("입력 리더 회귀: 실제 입력 스트림에서 답을 잃지 않는다", () => {
  const sinkErr = () => new Writable({ write(_c, _e, cb) { cb(); } });
  test("여러 줄이 한꺼번에 들어와도 질문 순서대로 한 줄씩 답한다(뒤 줄 유실 없음)", async () => {
    const input = new PassThrough(); input.end("123456\nyes\nthird\n");
    const p = createPrompter(input, sinkErr());
    assert.equal(await p.ask("q1"), "123456");
    assert.equal(await p.ask("q2"), "yes");
    assert.equal(await p.ask("q3"), "third");
    p.close();
  });
  test("질문마다 나중에 들어오는 답도 받는다", async () => {
    const input = new PassThrough();
    const p = createPrompter(input, sinkErr());
    const first = p.ask("q1");
    input.write("123456\n");
    assert.equal(await first, "123456");
    const second = p.ask("q2");
    input.write("yes\n");
    assert.equal(await second, "yes");
    p.close();
  });
  test("엔터만 치면 빈 답이다(실제 메일 질문의 기본 아니오가 된다)", async () => {
    const input = new PassThrough(); input.end("\n");
    const p = createPrompter(input, sinkErr());
    assert.equal(await p.ask("q"), "");
    p.close();
  });
  test("입력이 끝나면(EOF) 남은 질문은 undefined다", async () => {
    const input = new PassThrough(); input.end("only\n");
    const p = createPrompter(input, sinkErr());
    assert.equal(await p.ask("q1"), "only");
    assert.equal(await p.ask("q2"), undefined);
    p.close();
  });
  test("질문 문구는 입력 값을 되울리지 않고 질문 자체만 쓴다", async () => {
    const written = [];
    const err = new Writable({ write(c, _e, cb) { written.push(String(c)); cb(); } });
    const input = new PassThrough(); input.end("secret-code\n");
    const p = createPrompter(input, err);
    await p.ask("[S3] 코드: ");
    assert.deepEqual(written, ["[S3] 코드: "]);
    p.close();
  });
  test("실제 표준 입력(자식 프로세스 파이프)으로 main을 돌리면 code·sesReal을 거쳐 인증 직후 로그인까지 도달한다", () => {
    const ALL200 = structuredClone(RAW);
    for (const k of Object.keys(ALL200.requests)) ALL200.requests[k].okStatus = [200];
    ALL200.notGrantedErrorCode = "NG";
    const child = [
      "const { main } = await import(process.env.OBE_SCRIPT);",
      "const f = async (u) => (new URL(u).pathname.endsWith('/login') ? new Response('{\"error\":\"NG\"}', { status: 403 }) : new Response('{}', { status: 200 }));",
      "const out = [];",
      "await main(['--config', process.env.OBE_CFG, '--execute', '--inputs', process.env.OBE_IN], {}, { out: (s) => out.push(s), err: () => {} }, f, { runSmoke: async () => [{ status: 'PASS' }] });",
      "process.stdout.write(out.join('\\n'));",
    ].join("\n");
    return withFiles({ c: ALL200, i: { ...SECRETS, deployedCommits: COMMITS } }, (paths) => {
      const p = spawnSync(process.execPath, ["--input-type=module", "-e", child], {
        encoding: "utf8", input: "123456\nyes\n",
        env: { ...process.env, OBE_SCRIPT: SCRIPT, OBE_CFG: paths.c, OBE_IN: paths.i },
      });
      const res = JSON.parse(p.stdout);
      const s = byId(res);
      assert.equal(s.S3.status, "PASS", s.S3.reason);
      assert.equal(s.S4.evidence.errorCode, "NG", "인증 뒤 로그인을 실제로 호출한다"); // 이 모의 서버는 로그인을 늘 거부한다
    });
  });
});

describe("S8a 관찰 (C): winnerRtRejectedAfter가 없으면 PASS가 아니다", () => {
  for (const id of ["S8a-W", "S8a-M"]) {
    test(`${id}은 이긴 쪽 새 refresh 거부 관찰이 없으면 NOT_RUN이다`, () => {
      const r = judgeManual(id, { status: "PASS", note: "x", observed: { concurrentSingleSuccess: true } }, {});
      assert.equal(r.status, "NOT_RUN"); assert.match(r.reason, /winnerRtRejectedAfter/);
    });
    test(`${id}은 두 관찰을 모두 적으면 PASS다`, () => {
      const m = { status: "PASS", note: "x", observed: { concurrentSingleSuccess: true, winnerRtRejectedAfter: true } };
      assert.equal(judgeManual(id, m, {}).status, "PASS");
    });
  }
});

describe("S10 해제 증명: 이번 해제로 그 연결이 폐기됐다고 가리킬 수 있을 때만 PASS다", () => {
  const observed = { toolWorkedJustBefore: true, completedShown: true, accessDenied: true };
  const s10 = (disconnectProof) => judgeManual("S10", { status: "PASS", note: "x", observed, disconnectProof }, PREREQ_ON);
  test("두 판정이 모두 충족되면 PASS다", () => {
    const r = s10(PROOF);
    assert.equal(r.status, "PASS");
    assert.deepEqual(Object.values(r.parts).map((x) => x.status), ["PASS", "PASS"]);
  });
  for (const key of Object.keys(PROOF)) {
    test(`${key}가 없거나 형식이 다르면 NOT_RUN이고 이름이 나온다`, () => {
      for (const bad of [undefined, null, "1", -1]) {
        const r = s10({ ...PROOF, [key]: bad });
        assert.equal(r.status, "NOT_RUN"); assert.match(r.reason, new RegExp(key));
      }
    });
  }
  const cases = [
    ["해제 전 읽기가 시작보다 늦음", { readBeforeAt: PROOF.startedAt + 1 }, "NOT_RUN", /시각 순서/],
    ["완료가 시작보다 이름", { completedAt: PROOF.startedAt - 1 }, "NOT_RUN", /시각 순서/],
    ["해제 뒤 읽기가 완료보다 이름", { readAfterAt: PROOF.completedAt - 1 }, "NOT_RUN", /시각 순서/],
    ["예전 해제의 기록", { recordedDisconnectAt: PROOF.startedAt - 1 }, "NOT_RUN", /구간 밖/],
    ["완료보다 한참 뒤의 해제 기록", { recordedDisconnectAt: PROOF.completedAt + 21 }, "NOT_RUN", /구간 밖/],
    ["동의가 해제보다 늦은 연결", { grantConsentedAt: PROOF.recordedDisconnectAt + 1 }, "NOT_RUN", /재연결된 다른 연결/],
    ["해제 뒤 다른 연결을 읽음", { sameGrantAfter: false }, "NOT_RUN", /같지 않음/],
    ["다시 연결돼 새 연결이 살아 있음", { liveGrantsAfter: 1 }, "NOT_RUN", /재연결/],
    ["재사용 감지로만 폐기됨(새 해제 기록 없음)", { disconnectIdChanged: false }, "NOT_RUN", /다른 이유의 폐기/],
    ["해제 전에 이미 폐기된 연결", { liveGrantsBefore: 0 }, "NOT_RUN", /정확히 1개/],
    ["해제 전 연결이 여러 개", { liveGrantsBefore: 2 }, "NOT_RUN", /정확히 1개/],
    ["해제 전 토큰 기록이 없음", { unusedTokensBefore: 0 }, "NOT_RUN", /전후를 비교/],
    ["쓰지 않은 토큰 기록이 남음", { unusedTokensAfter: 1 }, "NOT_RUN", /남아 있음/],
    ["완료 뒤에도 폐기 표식이 없음", { grantRevokedAfter: false }, "FAIL", /폐기 표식이 없음/],
  ];
  for (const [name, change, status, reason] of cases) {
    test(`${name}: ${status}`, () => {
      const r = s10({ ...PROOF, ...change });
      assert.equal(r.status, status); assert.match(r.reason, reason);
      assert.equal(judgeDisconnectProof({ ...PROOF, ...change }).status, status);
    });
  }
  test("해제 증명은 PASS인데 도구가 계속 되면 종합은 FAIL이고 두 판정이 따로 남는다", () => {
    const m = { status: "FAIL", note: "해제 뒤에도 도구가 됨", observed: { ...observed, accessDenied: false }, disconnectProof: PROOF };
    for (const [id, prereq] of [["S10", PREREQ_ON], ["S10c", { chatgptClientRegistered: true }]]) {
      const r = judgeManual(id, m, prereq);
      assert.equal(r.status, "FAIL", id);
      assert.equal(r.parts.accessBlocked.status, "FAIL", id); assert.equal(r.parts.disconnectProof.status, "PASS", id);
    }
    const bare = judgeManual("S10", { status: "FAIL", note: "x" }, PREREQ_ON);
    assert.equal(bare.status, "FAIL"); assert.deepEqual(Object.values(bare.parts).map((x) => x.status), ["NOT_RUN", "NOT_RUN"]);
  });
  test("S10·S10c 결과에는 상태와 상관없이 갱신 거부 미확인이 남는다", () => {
    for (const status of ["PASS", "FAIL", "NOT_RUN"]) {
      const rows = byId(finalize(Object.fromEntries(STEPS.map(([id]) => [id, { status }])), { cfg: { loopback: false }, configVersion: CV }));
      for (const id of ["S10", "S10c"]) assert.match(rows[id].notVerified.join(), /\/token/);
      assert.equal(rows.S6.notVerified, undefined);
    }
  });
  test("S10c도 같은 증명이 필요하다", () => {
    const m = { status: "PASS", note: "x", observed: { ...observed, otherClientToolResultSeen: true } };
    assert.equal(judgeManual("S10c", m, { chatgptClientRegistered: true }).status, "NOT_RUN");
    assert.equal(judgeManual("S10c", { ...m, disconnectProof: PROOF }, { chatgptClientRegistered: true }).status, "PASS");
  });
});

const hasTools = ["bash", "jq"].every((c) => spawnSync(c, ["--version"]).status === 0);
describe("S10 절차서의 읽기 명령 (가짜 aws)", { skip: hasTools ? false : "bash·jq 없음" }, () => {
  const doc = readFileSync(fileURLToPath(new URL("../deploy/open-beta-e2e.md", import.meta.url)), "utf8");
  const snippet = /```bash\n(# 값은 화면에[\s\S]*?)```/.exec(doc)[1];
  const IDS = ["ACCT-FAKE", "CLI-FAKE", "GRANT-OLD-FAKE", "GRANT-FAKE", "GRANT-NEW-FAKE", "DISC-OLD-FAKE", "DISC-NEW-FAKE"];
  const row = (pk, extra = {}) => ({ pk: { S: pk }, ...extra });
  const revoked = { revoked: { BOOL: true } };
  const consent = (ids, disc, at) => row("Consent#ACCT-FAKE#CLI-FAKE", { grantIds: { SS: ids }, disconnectId: { S: disc }, disconnectedAt: { N: String(at) } });
  const token = (kind, id, extra = {}) => row(`${kind}#${id}`, { grantId: { S: "GRANT-FAKE" }, ...extra });
  const used = token("RefreshToken", "used", { consumed: { N: "1" } });
  const base = [row("Grant#GRANT-OLD-FAKE", revoked), row("Grant#GRANT-FAKE", { consentedAt: { N: "1700" } }), token("AccessToken", "a"), token("RefreshToken", "r"), used, consent(["GRANT-OLD-FAKE", "GRANT-FAKE"], "DISC-OLD-FAKE", 900)];
  const done = [row("Grant#GRANT-OLD-FAKE", revoked), row("Grant#GRANT-FAKE", { consentedAt: { N: "1700" }, ...revoked }), used, consent(["GRANT-OLD-FAKE", "GRANT-FAKE"], "DISC-NEW-FAKE", 1800)];

  /** 절차서 명령을 그대로 돌린다. before와 after 사이에 가짜 저장소를 바꾼다. */
  function run(first, second) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "obe-aws-"));
    try {
      writeFileSync(path.join(dir, "1.json"), JSON.stringify(first)); writeFileSync(path.join(dir, "2.json"), JSON.stringify(second));
      writeFileSync(path.join(dir, "aws"), `#!${process.execPath}
const fs = require("node:fs"); const a = process.argv.slice(2); const v = (k) => a[a.indexOf(k) + 1];
fs.appendFileSync(${JSON.stringify(path.join(dir, "calls"))}, a[0] + " " + a[1] + "\\n");
const rows = JSON.parse(fs.readFileSync(process.env.DB, "utf8"));
const die = (kind) => { console.error("An error occurred (" + kind + ") when calling: arn:aws:iam::000000000000:user/x"); process.exit(254); };
if (typeof rows === "string") die(rows);
// 실제 DynamoDB처럼 예약어를 그대로 쓴 식, 정의하지 않은 이름, 쓰지 않은 이름을 거부한다.
const names = a.includes("--expression-attribute-names") ? JSON.parse(v("--expression-attribute-names")) : {};
const words = ["--projection-expression", "--key-condition-expression"].filter((k) => a.includes(k)).flatMap((k) => v(k).split(/[^#:\\w]+/)).filter(Boolean);
const RESERVED = new Set(["CONSUMED", "TTL", "STATUS", "KEY", "KEYS", "NAME", "VALUE", "TOKEN", "COUNT"]);
if (words.some((w) => RESERVED.has(w.toUpperCase()) || (w[0] === "#" && !names[w])) || Object.keys(names).some((n) => !words.includes(n))) die("ValidationException");
if (a[1] === "get-item") { const r = rows.find((x) => x.pk.S === JSON.parse(v("--key")).pk.S); if (r) console.log(JSON.stringify({ Item: Object.fromEntries(v("--projection-expression").split(",").map((k) => names[k] ?? k).filter((k) => r[k]).map((k) => [k, r[k]])) })); }
else { const g = JSON.parse(v("--expression-attribute-values"))[":g"].S; console.log(JSON.stringify({ Items: rows.filter((x) => x.grantId?.S === g).map((x) => ({ pk: x.pk })) })); }
`, { mode: 0o755 });
      const script = `${snippet}\nexport DB=${dir}/1.json; before; echo ---; export DB=${dir}/2.json; after\n`;
      const file = path.join(dir, "s.sh"); writeFileSync(file, script);
      const r = spawnSync("bash", [file], { input: "ACCT-FAKE\nCLI-FAKE\ntok\ncon\n", encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
      const [b, a] = r.stdout.trim().split("---");
      return { all: r.stdout + r.stderr, b: b.trim(), a: a.trim(), calls: new Set(readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n")) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  const noIds = (text) => { for (const id of IDS) assert.ok(!text.includes(id), "출력에 식별자가 있다"); };

  test("정상 해제: 출력 값이 실행기 입력 이름과 맞고 식별자가 없으며 읽기 명령만 쓴다", () => {
    const { all, b, a, calls } = run(base, done);
    const got = { ...JSON.parse(b.slice(b.indexOf("{"))), ...JSON.parse(a) };
    const { readBeforeAt, readAfterAt, ...rest } = got;
    assert.ok(readAfterAt >= readBeforeAt);
    assert.deepEqual(rest, { liveGrantsBefore: 1, unusedTokensBefore: 2, liveGrantsAfter: 0, unusedTokensAfter: 0, sameGrantAfter: true, grantRevokedAfter: true, disconnectIdChanged: true, grantConsentedAt: 1700, recordedDisconnectAt: 1800 });
    assert.deepEqual(Object.keys({ ...got, startedAt: 0, completedAt: 0 }).sort(), Object.keys(PROOF).sort());
    assert.deepEqual([...calls].sort(), ["dynamodb get-item", "dynamodb query"]);
    noIds(all);
  });
  test("재연결·재사용 감지는 각각 살아 있는 연결 수와 해제 기록 불변으로 드러난다", () => {
    const re = JSON.parse(run(base, [...done.slice(0, 3), row("Grant#GRANT-NEW-FAKE", { consentedAt: { N: "1900" } }), consent(["GRANT-OLD-FAKE", "GRANT-FAKE", "GRANT-NEW-FAKE"], "DISC-NEW-FAKE", 1800)]).a);
    assert.equal(re.liveGrantsAfter, 1);
    const reuse = JSON.parse(run(base, [...done.slice(0, 3), base.at(-1)]).a);
    assert.equal(reuse.grantRevokedAfter, true); assert.equal(reuse.disconnectIdChanged, false);
  });
  test("읽기 실패는 값을 내지 않고 오류 종류만 보여 준다(원문 없음)", () => {
    for (const [kind, shown] of [["AccessDeniedException", "AccessDeniedException"], ["ValidationException", "ValidationException"], ["SomethingElseException", "기타"]]) {
      const { all, a } = run(base, kind);
      assert.equal(a, "읽기 실패"); assert.match(all, new RegExp(`오류 종류: ${shown}\\n`));
      assert.doesNotMatch(all, /SomethingElse|arn:|000000000000|An error/); noIds(all);
    }
  });
});

// ---------- MCP 토큰 단계 (RPL-447) ----------
// OAuth·MCP 쪽은 실제 서버 코드(oidc-provider 조립 + MCP Lambda 처리기)를 가짜 저장소 위에서 돌린다. 로그인·동의 화면만 건너뛰고
// 인가 주소의 PKCE 값으로 code를 직접 만든다. 실제 DEV와 AWS는 호출하지 않는다.
const T_ISSUER = "https://auth.example.test";
const T_MCP = "https://mcp.example.test/mcp";
const T_CLIENT = "fake-claude-client";
const T_ACCOUNT = "acct-token-steps-fake";
const RAW_T = { ...RAW_ON, alpha: { ...RAW_ON.alpha, oauthUrl: T_ISSUER }, allowedHosts: [...RAW_ON.allowedHosts, "auth.example.test"], mcpOAuthClientId: T_CLIENT };
const TOKEN_IDS = [...TOKEN_STEPS];
const jsonRes = (status, body = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const formInit = (fields) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

/**
 * intercept({ at, fields, n, forward })가 Response를 주면 그 요청의 응답만 바꾼다.
 * 토큰 요청은 기본으로 한 건씩 끝낸다(동시 요청의 승자가 항상 한쪽으로 정해진다). interleave면 실제로 겹쳐 돌린다.
 * at은 "auth/token:refresh_token"처럼 서버·경로·grant_type이고 n은 같은 at의 순번(1부터)이다. forward()는 실제 서버로 보낸다.
 */
async function tokenWorld(intercept = () => undefined, { interleave = false } = {}) {
  const web = mockServer();
  const { r: prior } = await execute(web, { raw: RAW_T });
  const ddb = createFakeDynamo();
  ddb.rawPut("live-status-table", { accountId: T_ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "obe-kid", alg: "ES256", use: "sig" };
  const service = await createOAuthService({
    getParameter: async (n) => (n === "p-jwk" ? JSON.stringify(jwk) : JSON.stringify([crypto.randomBytes(32).toString("base64url")])),
    names: { providerJwk: "p-jwk", cookieKeys: "p-cookie" }, issuer: T_ISSUER, resourceId: T_MCP,
    clients: [{ client_id: T_CLIENT, redirect_uris: [CLAUDE_CALLBACK_URI], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: "mcp:read" }],
    dynamo: { client: ddb.client, commands, tableName: "live-token-table", accountStatusTable: "live-status-table" },
    consent: { hasExplicitConsent: async () => true, hasReusableConsent: async () => true },
  });
  const oauth = createOAuthLambdaHandler({ service, issuer: T_ISSUER, resourceId: T_MCP });
  const clock = { shift: 0 };
  const verifyAccess = createAccessVerifier({
    store: createDynamoReadStore({ client: ddb.client, commands, tableName: "live-token-table", accountStatusTable: "live-status-table" }),
    resourceId: T_MCP, requiredScope: "mcp:read", now: () => Math.floor((Date.now() + clock.shift) / 1000),
  });
  const mcp = createLambdaHandler({
    OAUTH_MCP_AUTH: "on", OAUTH_RESOURCE_METADATA_URL: `${T_ISSUER}/.well-known/oauth-protected-resource`,
    REMOTE_HARNESS_ALLOWED_HOSTS: "mcp.example.test", OAUTH_RESOURCE_ID: T_MCP, OAUTH_ISSUER: T_ISSUER,
  }, { verifyAccess });
  const secrets = new Set(); const calls = []; let queue = Promise.resolve();
  const keep = (...values) => { for (const v of values) if (v) secrets.add(v); };
  const lambda = async (url, init = {}) => {
    const u = new URL(url); const method = init.method ?? "GET";
    const headers = { host: u.host, ...Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])) };
    const res = await (u.host === "mcp.example.test" ? mcp : oauth)({
      version: "2.0", rawPath: u.pathname, rawQueryString: u.search.slice(1), headers, body: init.body, isBase64Encoded: false,
      requestContext: { http: { method, path: u.pathname, sourceIp: "203.0.113.5" } },
    });
    return new Response(res.body || null, { status: res.statusCode, headers: res.headers });
  };
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const host = u.host === "127.0.0.1:9" ? "web" : u.host.split(".")[0];
    const fields = host === "auth" && init.body ? Object.fromEntries(new URLSearchParams(init.body)) : {};
    keep(fields.code, fields.code_verifier, fields.refresh_token, fields.token, init.headers?.authorization?.slice(7));
    const at = `${host}${u.pathname}${fields.grant_type ? `:${fields.grant_type}` : ""}`;
    calls.push(at);
    const forward = () => (host === "web" ? web.fetch(url, init) : lambda(url, init));
    const n = calls.filter((c) => c === at).length;
    const answer = async () => (await intercept({ at, fields, n, forward })) ?? await forward();
    let res;
    if (host === "auth" && !interleave) { const turn = queue.then(answer); queue = turn.catch(() => {}); res = await turn; } else res = await answer();
    const body = await res.clone().json().catch(() => null);
    keep(body?.access_token, body?.refresh_token);
    return res;
  };
  /** 사람 흉내: 로그인·동의를 마친 브라우저가 받게 될 복귀 주소를 돌려준다. */
  const mint = async (authorizeUrl, { expired = false } = {}) => {
    const q = new URL(authorizeUrl).searchParams;
    assert.deepEqual([q.get("response_type"), q.get("redirect_uri"), q.get("client_id"), q.get("code_challenge_method"), q.get("resource"), q.get("scope")],
      ["code", CLAUDE_CALLBACK_URI, T_CLIENT, "S256", T_MCP, "mcp:read"]);
    const grant = new service.provider.Grant({ clientId: T_CLIENT, accountId: T_ACCOUNT });
    grant.addResourceScope(T_MCP, "mcp:read");
    const record = new service.provider.AuthorizationCode({
      accountId: T_ACCOUNT, clientId: T_CLIENT, grantId: await grant.save(), redirectUri: CLAUDE_CALLBACK_URI, scope: "mcp:read",
      codeChallenge: q.get("code_challenge"), codeChallengeMethod: "S256", resource: T_MCP, sessionUid: `s-${crypto.randomUUID()}`,
      ...(expired ? { expiresIn: 1 } : {}),
    });
    const code = await record.save(); keep(code);
    if (expired) await new Promise((resolve) => { setTimeout(resolve, 2100); });
    return { code, url: `${CLAUDE_CALLBACK_URI}?${new URLSearchParams({ code, state: q.get("state"), iss: T_ISSUER })}` };
  };
  const run = async ({ ask = async ({ url }) => (await mint(url)).url, raw = RAW_T, ...rest } = {}) => {
    const masker = new Masker(); const notices = [];
    const r = await runTokenSteps(cfgOf(raw), {
      prior, fetch, masker, secrets: SECRETS, deployedCommits: COMMITS, oauthConfigVersion: CV, askCallback: ask,
      now: () => Date.now() + clock.shift, sleep: async (ms) => { clock.shift += ms; }, notice: (s) => notices.push(s), ...rest,
    });
    return { r, s: byId(r), text: render(r, masker) + notices.join("\n"), raw: JSON.stringify(r) };
  };
  return { prior, fetch, lambda, mint, run, calls, secrets, clock };
}
const noSecrets = (w, text) => { for (const v of [...w.secrets, ...ALL_SECRETS]) assert.ok(!text.includes(v), "비밀값이 출력에 있다"); };

describe("MCP 토큰 단계 (실제 OAuth·MCP 서버 코드, 가짜 저장소)", () => {
  test("고정 복귀 주소와 scope가 서버 등록 값과 같다", () => {
    assert.equal(TOKEN_REDIRECT_URI, CLAUDE_CALLBACK_URI); assert.equal(TOKEN_SCOPE, MCP_SCOPE);
  });

  test("로그인 3번으로 여섯 단계가 모두 PASS이고 비밀값이 없다. 모의 대상이라 판정은 HOLD다", async () => {
    const w = await tokenWorld();
    let asked = 0;
    const { r, s, raw, text } = await w.run({ ask: async ({ url }) => { asked += 1; return (await w.mint(url)).url; } });
    assert.equal(asked, 3);
    for (const id of TOKEN_IDS) assert.equal(s[id].status, "PASS", `${id} ${JSON.stringify(s[id])}`);
    assert.ok(w.clock.shift >= 1_800_000, "access 만료까지 기다린 뒤 판정한다");
    assert.equal(s.S10a.evidence.accessAfterRevoke.status, 200); assert.equal(s.S10a.evidence.accessAfterExpiry.status, 401);
    assert.equal(r.verdict, "HOLD");
    assert.ok(w.secrets.size > 10); noSecrets(w, text); noSecrets(w, raw); // 마스킹 전 결과에도 원문이 없다
    // 앞 실행의 다른 단계는 그대로다. 합치기에서 사람 입력으로 토큰 단계를 바꾸지 못한다.
    for (const row of w.prior.steps) if (!TOKEN_STEPS.has(row.id)) assert.equal(s[row.id].status, row.status);
    const merged = byId(mergeManual(r, { deployedCommits: COMMITS, oauthConfigVersion: CV, manual: { S5a: { status: "FAIL", note: "x" } } }));
    for (const id of TOKEN_IDS) assert.equal(merged[id].status, "PASS");
    // 이미 PASS인 묶음은 다시 로그인을 요구하지 않는다.
    const again = await w.run({ prior: r, ask: async () => assert.fail("다시 묻지 않는다") });
    for (const id of TOKEN_IDS) assert.equal(again.s[id].status, "PASS");
  });

  test("복귀 페이지가 code를 먼저 제출해도 verifier가 없으면 실패하고 code는 소비되지 않는다", async () => {
    const w = await tokenWorld();
    const { s } = await w.run({ ask: async ({ url }) => {
      const m = await w.mint(url);
      const form = { grant_type: "authorization_code", code: m.code, redirect_uri: CLAUDE_CALLBACK_URI, client_id: T_CLIENT, resource: T_MCP };
      for (const extra of [{}, { code_verifier: crypto.randomBytes(32).toString("base64url") }]) {
        const early = await w.lambda(`${T_ISSUER}/token`, formInit({ ...form, ...extra }));
        assert.equal(early.status, 400); assert.equal((await early.json()).access_token, undefined);
      }
      return m.url;
    } });
    for (const id of TOKEN_IDS) assert.equal(s[id].status, "PASS", id);
  });

  test("상태값·발급자·주소가 다르거나 인가가 거절되면 code를 서버에 보내지 않고 NOT_RUN이다", async () => {
    const edits = {
      state: (u) => u.searchParams.set("state", "wrong"), dupState: (u) => u.searchParams.append("state", "x"), noIss: (u) => u.searchParams.delete("iss"),
      iss: (u) => u.searchParams.set("iss", "https://other.example.test"), host: (u) => { u.hostname = "claude.example.test"; },
      denied: (u) => { u.searchParams.delete("code"); u.searchParams.set("error", "access_denied"); }, noCode: (u) => u.searchParams.delete("code"),
    };
    const w = await tokenWorld();
    for (const [name, edit] of Object.entries(edits)) {
      const { s, raw } = await w.run({ ask: async ({ url }) => { const u = new URL((await w.mint(url)).url); edit(u); return u.href; } });
      for (const id of TOKEN_IDS) assert.equal(s[id].status, "NOT_RUN", `${name} ${id}`);
      noSecrets(w, raw);
    }
    const garbage = await w.run({ ask: async () => "not a url SECRET-LINE-FAKE" });
    assert.ok(!garbage.raw.includes("SECRET-LINE")); assert.equal(garbage.s.S5a.status, "NOT_RUN");
    const skipped = await w.run({ ask: async () => undefined });
    for (const id of TOKEN_IDS) assert.equal(skipped.s[id].status, "NOT_RUN");
    assert.ok(!w.calls.some((c) => c.startsWith("auth/token")), "검사에서 걸린 code는 제출하지 않는다");
  });

  test("만료된 code와 이미 쓴 code는 거부되고, 새 주소로 다시 시도한다. 세 번 실패하면 NOT_RUN이다", async () => {
    // 두 번째 교환은 같은 요청을 먼저 한 번 보내 code를 소비시킨다(실제 재사용).
    const w = await tokenWorld(async ({ at, n, forward }) => { if (at === "auth/token:authorization_code" && n === 2) assert.equal((await forward()).status, 200); });
    const reasons = [];
    const { s, raw } = await w.run({ ask: async ({ url, retryReason }) => { reasons.push(retryReason); return (await w.mint(url, { expired: reasons.length === 1 })).url; } });
    assert.match(reasons[1], /만료/); assert.match(reasons[2], /이미 쓰였거나/);
    for (const id of TOKEN_IDS) assert.equal(s[id].status, "PASS", id);
    noSecrets(w, raw);
    const never = await tokenWorld(({ at }) => (at === "auth/token:authorization_code" ? jsonRes(400, { error: "invalid_grant" }) : undefined));
    const f = await never.run();
    for (const id of TOKEN_IDS) assert.equal(f.s[id].status, "NOT_RUN");
  });

  // refresh 요청 순번: 1=S8b 웹 RT 제출, 2=S7-M, 3=S8-M 재사용, 4=S8-M 새 RT, 5·6=S8a-M 동시, 7=이긴 쪽 새 RT, 8=S10a 폐기 뒤.
  // MCP 요청 순번(/mcp): 1=자동 점검, 2=원본, 3=변조, 4=회전 뒤 새 access, 5=재사용 뒤 같은 access, 6=폐기 전, 7=폐기 뒤, 8부터=만료 뒤.
  const REFRESH = "auth/token:refresh_token";
  const FAKE_TOKENS = { access_token: "AT-SECRET-leak", refresh_token: "RT-SECRET-leak", expires_in: 1800 };
  const TARGETS = [["S5a", "mcp/mcp", 3], ["S8b", REFRESH, 1], ["S7-M", REFRESH, 2], ["S8-M", REFRESH, 3], ["S8-M", REFRESH, 4], ["S8a-M", REFRESH, 7], ["S10a", "auth/revoke", 1], ["S10a", REFRESH, 8]];

  test("네트워크 오류·404·429·5xx는 어느 단계에서도 PASS나 FAIL이 되지 않는다", async () => {
    for (const [id, at, n] of [...TARGETS, ["S7-M", "mcp/mcp", 4], ["S8-M", "mcp/mcp", 5], ["S10a", "mcp/mcp", 7]]) {
      for (const status of [0, 404, 429, 500, 503]) {
        const w = await tokenWorld((c) => { if (c.at !== at || c.n !== n) return undefined; if (status === 0) throw new Error(`boom ${JSON.stringify(c.fields)}`); return jsonRes(status, { error: "invalid_grant" }); });
        const { s, raw } = await w.run();
        assert.equal(s[id].status, "NOT_RUN", `${id} ${at}#${n} ${status} ${JSON.stringify(s[id])}`);
        noSecrets(w, raw);
      }
    }
    const down = await tokenWorld((c) => (c.at === "mcp/mcp" && c.n >= 8 ? jsonRes(503) : undefined));
    assert.equal((await down.run()).s.S10a.status, "NOT_RUN", "만료 뒤 확인이 계속 503이면 판정하지 않는다");
  });

  test("거부돼야 할 요청이 성공하면 FAIL이고 뒤 단계를 하지 않는다", async () => {
    for (const [id, at, n] of TARGETS.filter(([id]) => id !== "S7-M")) {
      if (at === "auth/revoke") continue;
      const w = await tokenWorld((c) => (c.at === at && c.n === n ? jsonRes(200, at === REFRESH ? FAKE_TOKENS : { result: { tools: [{ name: "x" }] } }) : undefined));
      const { s, raw } = await w.run();
      assert.equal(s[id].status, "FAIL", `${id} #${n}`);
      if (id !== "S10a") assert.match(s.S10a.reason, new RegExp(`BLOCKED: ${id} FAIL`));
      noSecrets(w, raw);
    }
    const alive = await tokenWorld((c) => (c.at === "mcp/mcp" && c.n === 8 ? jsonRes(200, { result: { tools: [{ name: "x" }] } }) : undefined));
    assert.equal((await alive.run()).s.S10a.status, "FAIL", "만료 뒤에도 access가 되면 불합격");
    const path = await tokenWorld((c) => (c.at === "mcp/revoke" && c.n === 2 ? jsonRes(200) : undefined));
    assert.equal((await path.run()).s.S10a.status, "FAIL", "MCP 주소의 /revoke가 404가 아니면 불합격");
    const both = await tokenWorld((c) => (c.at === REFRESH && (c.n === 5 || c.n === 6) ? jsonRes(200, FAKE_TOKENS) : undefined));
    assert.equal((await both.run()).s["S8a-M"].status, "FAIL", "동시 요청 2건 성공은 불합격");
  });

  test("invalid_grant가 아닌 거부는 PASS가 아니다", async () => {
    for (const [id, at, n] of TARGETS.filter(([, at]) => at === REFRESH)) {
      const w = await tokenWorld((c) => (c.at === at && c.n === n ? jsonRes(400, { error: "invalid_request" }) : undefined));
      assert.equal((await w.run()).s[id].status, "FAIL", `${id} #${n}`);
    }
  });

  test("S8b: MCP refresh가 웹에서 통하면 FAIL, 대조 요청이 실패하면 NOT_RUN이다", async () => {
    // 앞 실행이 쓴 웹 요청과 섞이지 않게 토큰 단계의 웹 갱신만 센다: 1=MCP RT 제출, 2=웹 RT 대조.
    const accept = await tokenWorld((c) => (c.at === "web/t/refresh" && c.n === 1 ? jsonRes(200, { data: { accessToken: "AT-SECRET-x" } }) : undefined));
    assert.equal((await accept.run()).s.S8b.status, "FAIL");
    const control = await tokenWorld((c) => (c.at === "web/t/refresh" && c.n === 2 ? jsonRes(403, { error: "origin_denied" }) : undefined));
    assert.equal((await control.run()).s.S8b.status, "NOT_RUN");
    const noLogin = await tokenWorld((c) => (c.at === "web/t/login" ? jsonRes(429) : undefined));
    const r = await noLogin.run();
    assert.equal(r.s.S8b.status, "NOT_RUN"); assert.equal(r.s["S8-M"].status, "PASS");
  });

  test("S8a-M: 두 요청이 겹쳐 둘 다 거부되면 PASS로 세지 않고 새 연결로 다시 묻는다", async () => {
    const w = await tokenWorld(undefined, { interleave: true });
    const labels = [];
    const { s, raw } = await w.run({ ask: async ({ url, label }) => { labels.push(label); return (await w.mint(url)).url; } });
    const st = s["S8a-M"];
    assert.notEqual(st.status, "FAIL");
    if (st.evidence.concurrent.every((x) => x.status === 400)) {
      assert.equal(st.status, "NOT_RUN"); assert.equal(st.evidence.accessAfter.status, 401);
      assert.equal(labels.filter((x) => x.includes("S8a-M")).length, 3);
    }
    assert.equal(s.S10a.status, "PASS"); noSecrets(w, raw);
    // 첫 연결에서 승자가 없어도 다음 연결에서 승자가 정해지면 판정한다.
    const second = await tokenWorld((c) => (c.at === "auth/token:refresh_token" && (c.n === 5 || c.n === 6) ? jsonRes(400, { error: "invalid_grant" }) : undefined));
    assert.equal((await second.run()).s["S8a-M"].status, "PASS");
  });

  test("S8a-M: 진 쪽이 503이면 연결이 살아 있어도 PASS가 아니고, 폐기됐으면 FAIL이다", async () => {
    // 6번째 요청을 서버로 보내지 않고 503으로 답하면 이긴 쪽의 연결은 살아 있다. 서버로 보낸 뒤 503으로 바꾸면 폐기돼 있다.
    // 503이면 새 연결로 다시 묻는다. 두 번째 물음에 엔터만 누르면 NOT_RUN으로 남는다.
    const kept = await tokenWorld((c) => (c.at === REFRESH && c.n === 6 ? jsonRes(503) : undefined));
    const once = await kept.run({ ask: async ({ url, label }) => (label.includes("다시") ? undefined : (await kept.mint(url)).url) });
    assert.equal(once.s["S8a-M"].status, "NOT_RUN"); assert.match(once.s["S8a-M"].reason, /503/); assert.equal(once.s.S10a.status, "PASS");
    const revoked = await tokenWorld(async (c) => { if (c.at !== REFRESH || (c.n !== 5 && c.n !== 6)) return undefined; const real = await c.forward(); return real.status === 200 ? real : jsonRes(503); });
    assert.equal((await revoked.run()).s["S8a-M"].status, "FAIL");
  });

  test("회전으로 받은 새 access가 되고 재사용 뒤 401인지 본다. 어긋나면 FAIL이 아니라 합격 보류(NOT_RUN)다", async () => {
    const good = (await (await tokenWorld()).run()).s;
    assert.equal(good["S7-M"].evidence.newAccess.status, 200); assert.equal(good["S8-M"].evidence.accessAfterReuse.status, 401);
    const dead = await tokenWorld((c) => (c.at === "mcp/mcp" && c.n === 4 ? jsonRes(401) : undefined));
    const s7 = (await dead.run()).s["S7-M"];
    assert.equal(s7.status, "NOT_RUN"); assert.match(s7.reason, /기대와 다름/);
    const alive = await tokenWorld((c) => (c.at === "mcp/mcp" && c.n === 5 ? jsonRes(200, { result: { tools: [{ name: "x" }] } }) : undefined));
    const s8 = (await alive.run()).s["S8-M"];
    assert.equal(s8.status, "NOT_RUN"); assert.match(s8.reason, /기대와 다름/);
  });

  test("다른 배포본·다른 주소의 앞 결과에는 토큰 단계를 붙이지 않는다(네트워크 호출 0건)", async () => {
    const w = await tokenWorld();
    const ask = async () => assert.fail("로그인을 요구하지 않는다");
    assert.deepEqual(w.prior.target, { commits: COMMITS, origins: { identity: "http://127.0.0.1:9", mcp: "https://mcp.example.test", oauth: T_ISSUER } });
    const hosts = [...RAW_T.allowedHosts, "other.example.test"];
    const B = { ...COMMITS, mcp: SHA_B };
    const noIdentity = { mcp: SHA_A, oauth: SHA_B };
    const noTarget = { ...w.prior }; delete noTarget.target;
    const cases = {
      redeployed: { raw: { ...RAW_T, targetCommits: B }, deployedCommits: B },
      extraService: { raw: { ...RAW_T, targetCommits: { ...COMMITS, web: SHA_A } }, deployedCommits: { ...COMMITS, web: SHA_A } },
      identityRedeployed: { raw: { ...RAW_T, targetCommits: { ...COMMITS, identity: SHA_A } }, deployedCommits: { ...COMMITS, identity: SHA_A } },
      identityMissing: { raw: { ...RAW_T, targetCommits: noIdentity }, deployedCommits: noIdentity, prior: { ...w.prior, target: { ...w.prior.target, commits: noIdentity } } },
      identity: { raw: { ...RAW_T, identityOrigin: "http://127.0.0.1:10" } },
      mcp: { raw: { ...RAW_T, allowedHosts: hosts, alpha: { ...RAW_T.alpha, mcpUrl: "https://other.example.test/mcp" } } },
      oauth: { raw: { ...RAW_T, allowedHosts: hosts, alpha: { ...RAW_T.alpha, oauthUrl: "https://other.example.test" } } },
      noTarget: { prior: noTarget },
      noOauth: { prior: { ...w.prior, target: { ...w.prior.target, origins: { ...w.prior.target.origins, oauth: null } } } },
    };
    for (const [name, opts] of Object.entries(cases)) await assert.rejects(() => w.run({ ask, ...opts }), /시험 대상이 다르다/, name);
    // CLI도 같은 이유로 멈추고 다른 항목의 이름만 알린다.
    await withFiles({ c: cases.redeployed.raw, i: { ...SECRETS, deployedCommits: B }, p: w.prior }, async ({ c, i, p }) => {
      const err = [];
      assert.equal(await main(["--token-steps", p, "--config", c, "--inputs", i, "--execute"], {}, { out: () => assert.fail("결과를 내지 않는다"), err: (x) => err.push(x) }, w.fetch, { askCallback: ask }), 1);
      assert.match(err.join("\n"), /commits\.mcp/);
    });
    assert.equal(w.calls.length, 0);
    // 스위치만 바꾼 같은 SHA 재배포는 대상이 같으므로 이어서 쓴다.
    const same = await w.run({ raw: structuredClone(RAW_T) });
    assert.equal(same.s.S5a.status, "PASS"); assert.deepEqual(same.r.target, w.prior.target);
  });

  test("합치기는 시험 대상을 보존하고, 기록이 없거나 다른 배포본의 입력이면 거부한다", async () => {
    const { prior } = await tokenWorld();
    assert.deepEqual(mergeManual(prior, { deployedCommits: COMMITS }).target, prior.target);
    // 값 없음·일부 누락·형식 오류·다른 SHA는 모두 거부하고, 무엇을 적어야 하는지 알려 준다.
    const bad = { none: undefined, empty: {}, mcpOnly: { mcp: SHA_A }, oauthOnly: { oauth: SHA_B }, short: { mcp: SHA_A, oauth: "abc" }, other: { mcp: SHA_B, oauth: SHA_B } };
    for (const [name, deployedCommits] of Object.entries(bad)) {
      assert.throws(() => mergeManual(prior, { deployedCommits }), /deployedCommits/, name);
      await withFiles({ p: prior, i: { ...SECRETS, deployedCommits } }, async ({ p, i }) => {
        const err = [];
        assert.equal(await main(["--merge", p, "--inputs", i], {}, { out: () => assert.fail("결과를 내지 않는다"), err: (x) => err.push(x) }), 1, name);
        assert.match(err.join(), /배포본 SHA를 .*deployedCommits/);
      });
    }
    const old = { ...prior }; delete old.target;
    assert.throws(() => mergeManual(old, { deployedCommits: COMMITS }), /기록이 없다/);
  });

  test("앞 실행이 부족하거나 배포·점검·설정이 맞지 않으면 토큰 요청 없이 NOT_RUN이다", async () => {
    const w = await tokenWorld();
    const edit = (id, status) => ({ ...w.prior, steps: w.prior.steps.map((x) => (x.id === id ? { id, title: x.title, status, reason: "x" } : x)) });
    const ask = async () => assert.fail("로그인을 요구하지 않는다");
    const cases = {
      V0: { prior: edit("V0", "NOT_RUN") }, S3: { prior: edit("S3", "NOT_RUN") }, S4: { prior: edit("S4", "NOT_RUN") }, fail: { prior: edit("S9", "FAIL") },
      sha: { deployedCommits: { ...COMMITS, oauth: SHA_A } }, client: { raw: { ...RAW_T, mcpOAuthClientId: undefined } }, config: { oauthConfigVersion: undefined }, configHash: { oauthConfigVersion: "f".repeat(64) },
      smoke: { runSmoke: async () => [{ step: "x", status: "FAIL" }] }, smokeZero: { runSmoke: async () => [] },
    };
    for (const [name, opts] of Object.entries(cases)) {
      const { s } = await w.run({ ask, ...opts });
      for (const id of TOKEN_IDS) assert.equal(s[id].status, "NOT_RUN", `${name} ${id}`);
    }
    // 메타데이터가 다른 Origin의 토큰 주소를 알려 주면 거기로 보내지 않는다.
    const evil = await tokenWorld(async (c) => (c.at === "auth/.well-known/oauth-authorization-server" && c.n === 2 ? jsonRes(200, { ...(await (await c.forward()).json()), token_endpoint: "https://other.example.test/token" }) : undefined));
    assert.equal((await evil.run({ ask })).s.S5a.status, "NOT_RUN");
    // 앞 결과가 실제 대상이었더라도 이번 대상이 모의 서버면 HOLD다. 반대도 같다.
    assert.equal((await w.run({ ask, prior: { ...edit("V0", "NOT_RUN"), loopback: false } })).r.loopback, true);
  });

  test("CLI: 허용 목록 밖 주소는 거부하고, 파이프 입력을 받지 않으며, 출력과 오류에 비밀값이 없다", async () => {
    const w = await tokenWorld();
    const inputs = { ...SECRETS, deployedCommits: COMMITS, oauthConfigVersion: CV };
    await withFiles({ c: RAW_T, badHost: { ...RAW_T, allowedHosts: RAW_ON.allowedHosts }, i: inputs, p: w.prior, junk: {} }, async ({ c, badHost, i, p, junk }) => {
      const lines = [];
      const io = { out: (s) => lines.push(s), err: (s) => lines.push(s) };
      const deps = { askCallback: async ({ url }) => (await w.mint(url)).url, now: () => Date.now() + w.clock.shift, sleep: async (ms) => { w.clock.shift += ms; } };
      const args = ["--token-steps", p, "--config", c, "--inputs", i];
      assert.equal(await main([...args, "--execute"], {}, io, w.fetch, deps), 1, "모의 대상은 HOLD다");
      const text = lines.join("\n");
      for (const id of TOKEN_IDS) assert.equal(byId(JSON.parse(lines.at(-1)))[id].status, "PASS");
      noSecrets(w, text); assert.match(text, /S10\(연결 해제\)을 끝낸 뒤/);
      const before = w.calls.length;
      assert.equal(await main(args, {}, io, w.fetch, deps), 1, "--execute가 없으면 계획만 낸다");
      assert.equal(await main(["--token-steps", p, "--config", badHost, "--inputs", i, "--execute"], {}, io, w.fetch, deps), 1);
      assert.match(lines.at(-1), /allowedHosts에 alpha\.oauthUrl/);
      assert.equal(await main(["--token-steps", junk, "--config", c, "--inputs", i, "--execute"], {}, io, w.fetch, deps), 1);
      assert.equal(await main([...args, "--merge", p], {}, io, w.fetch, deps), 1);
      assert.equal(w.calls.length, before, "거부된 실행은 요청을 보내지 않는다");
      const piped = spawnSync(process.execPath, [SCRIPT, ...args, "--execute"], { encoding: "utf8", input: "https://claude.ai/api/mcp/auth_callback?code=PIPED-FAKE\n", timeout: 30_000 });
      assert.equal(piped.status, 1); assert.match(piped.stderr, /터미널에서 직접/); assert.equal(piped.stdout, ""); assert.ok(!piped.stderr.includes("PIPED-FAKE"));
    });
  });
});
