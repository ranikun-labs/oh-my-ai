// 12차 추가 시나리오 (RPL-547). browser-full-e2e.mjs가 필요한 도구를 H로 넘겨 호출한다. 제품 수정(OAuth 계정 전환, ClientEpoch A안)이 들어오기 전에는
// 일부가 FAIL이어도 된다(결함을 드러내는 시나리오다). 가짜 응답·가짜 성공 없음. 확인할 수 없으면 PASS가 아니라 UNKNOWN·BLOCKED·NOT_RUN으로 기록한다.
import { randomBytes } from "node:crypto";

export async function runExtra(H) {
  const { F, rec, ok, browser, APP, OAUTH, newUser, registerVerified, obtainCode, exch, refresh, rpc, scanTokens, newTokenOwners, jwtSub, countModel } = H;
  const guard = async (id, fn) => { try { await fn(); } catch (e) { rec(id, "BLOCKED", `확인 불가: 실행 중 예외 ${String(e).split("\n")[0].slice(0, 160)}`); } };

  // ---- 공용 도구: 브라우저 컨텍스트를 따로 열어 /authorize를 로그인 화면에서 멈춰 두었다가(AuthTx 고정) 이어서 진행한다 ----
  async function parkedStart(user) {
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, locale: "ko-KR" });
    const pg = await ctx.newPage();
    const h = { ctx, pg, cap: null, pk: F.pkce(), user };
    await pg.route(/^https:\/\/claude\.ai\//, (r) => r.abort());
    const grab = (u) => { try { if (new URL(u).origin === "https://claude.ai" && !h.cap) h.cap = u; } catch { /* 무시 */ } };
    pg.on("request", (r) => grab(r.url())); pg.on("requestfailed", (r) => grab(r.url()));
    const q = new URLSearchParams({ client_id: F.CLIENT_ID, response_type: "code", redirect_uri: F.REDIRECT_URI, scope: "mcp:read", resource: F.RESOURCE, code_challenge: h.pk.challenge, code_challenge_method: "S256", state: "x12" });
    await pg.goto(`${OAUTH}/authorize?${q}`, { waitUntil: "load" }).catch(() => {});
    for (let i = 0; i < 10 && new URL(pg.url()).pathname !== "/login"; i++) await pg.waitForTimeout(500);
    h.startedAt = `${new URL(pg.url()).host}${new URL(pg.url()).pathname}`;
    return h;
  }
  async function parkedFinish(h) {
    const steps = [];
    for (let i = 0; i < 14 && !h.cap; i++) {
      const u = new URL(h.pg.url());
      if (u.pathname === "/login" && u.origin === APP && !steps.includes("login")) { steps.push("login"); await h.pg.locator("#login-user-id").fill(h.user.loginId); await h.pg.locator('input[type="password"]').first().fill(h.user.password); await h.pg.getByRole("button", { name: "로그인", exact: true }).click(); }
      else if (u.pathname.startsWith("/oauth/consent") && !steps.includes("consent")) { steps.push("consent"); await h.pg.getByRole("button", { name: /허용|동의|연결/ }).first().click(); }
      else await h.pg.waitForTimeout(700);
    }
    const fu = new URL(h.pg.url()); const term = h.cap ? new URL(h.cap) : null;
    const text = term ? "" : (await h.pg.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 80);
    await h.ctx.close().catch(() => {});
    return { steps, term, where: `${fu.host}${fu.pathname}`, text, code: term?.searchParams.get("code") ?? null, error: term?.searchParams.get("error") ?? null };
  }
  /** 계정의 연결 해제(철회) 준비: start + Identity handoff. consume()을 부르면 철회가 확정된다. */
  async function prepareDisconnect(user) {
    const { access } = await F.login(user);
    const jar = new F.Jar(); const key = randomBytes(16).toString("hex");
    const st = await F.req(F.HOST.oauth, "GET", `/disconnect/start?clientId=${F.CLIENT_ID}&disconnectKey=${key}`, { jar });
    const loc = st.location ? new URL(st.location, "https://x.invalid") : null; const frag = new URLSearchParams(loc?.hash?.replace(/^#/, "") ?? "");
    const bindingHash = frag.get("bindingHash"), interactionUid = frag.get("interactionUid");
    if (!bindingHash || !interactionUid) return { err: `해제 시작 응답에서 bindingHash·interactionUid를 얻지 못함(status=${st.status})` };
    const hf = await F.req(F.HOST.api, "POST", "/api/v1/auth/dev-ai/disconnect/handoff", { json: { clientId: F.CLIENT_ID, disconnectKey: key, bindingHash, interactionUid }, headers: { authorization: `Bearer ${access}`, origin: F.FE_ORIGIN } });
    if (hf.status !== 200 || !hf.json?.nonce) return { err: `핸드오프 실패(status=${hf.status}). LOCAL_DISCONNECT=true로 띄웠는지 확인한다` };
    return { consume: () => F.req(F.HOST.oauth, "POST", "/disconnect/consume", { json: { nonce: hf.json.nonce, interactionUid }, jar, headers: { origin: OAUTH } }) };
  }
  /** 코드를 교환하고, 새 토큰의 accountId가 user의 sub와 같은지 본다. */
  async function exchangeAndOwner(code, pk, user) {
    const before = new Set((await scanTokens()).map((i) => i.pk.S));
    const tk = await exch(code, pk);
    const sub = jwtSub((await F.login(user)).access);
    const owners = await newTokenOwners(before);
    return { status: tk.status, owners: owners.length, mine: owners.filter((o) => o === sub).length, err: tk.json?.error ?? "-" };
  }
  const mkWithHistory = async () => { const U = newUser(); await registerVerified(U); const c = await obtainCode(U); return c.code ? U : null; }; // 재연결 이력: 첫 흐름 + 두 번째 /authorize(코드 발급)까지

  // ---- B-PQ-3: 같은 client에서 서로 다른 사용자 P·Q가 동시에 연결 ----
  // 재연결 이력이 있는 P가 Q의 진행 중(로그인 화면에서 멈춘 AuthTx) 재연결·재동의·해제를 한다. 이것이 Q의 step2·Grant·Consent에 영향을 주면 안 된다.
  // 판정: Q가 같은 흐름에서 코드를 받고 교환 200, 새 토큰의 accountId가 Q의 sub일 때만 PASS. 대조(P 개입 없음)는 INFO로 같이 기록한다.
  await guard("B-PQ-3", async () => {
    const run = async (interfere) => {
      const P = await mkWithHistory(); const Q = await mkWithHistory();
      if (!P || !Q) return { blocked: "P 또는 Q의 이력 만들기(코드 발급) 실패" };
      const h = await parkedStart(Q);
      let pNote = "P 개입 없음";
      if (interfere) {
        const rc = await obtainCode(P); // P 재연결·재동의(같은 client)
        const d = await prepareDisconnect(P);
        const cs = d.err ? null : await d.consume(); // P 해제(철회)
        pNote = `P 재연결=${rc.code ? "코드" : "코드 없음"} P 해제=${d.err ?? `${cs.status}/${cs.json?.status ?? cs.json?.error ?? "-"}`}`;
      }
      const fin = await parkedFinish(h);
      let tk = null;
      if (fin.code) tk = await exchangeAndOwner(fin.code, h.pk, Q);
      const done = !!fin.code && tk?.status === 200 && tk.owners > 0 && tk.mine === tk.owners;
      return { done, note: `${pNote} / Q 시작 위치=${h.startedAt} Q steps=${fin.steps.join(",") || "-"} Q 종착=${fin.term ? `claude.ai code=${!!fin.code} error=${fin.error ?? "-"}` : `멈춤@${fin.where} 화면=${fin.text}`} 교환=${tk ? `${tk.status}/${tk.err} 새 토큰 ${tk.owners}개 중 Q 계정 ${tk.mine}개` : "-"}` };
    };
    const ctl = await run(false);
    rec("B-PQ-3-CONTROL 대조: P 개입 없이 이력 있는 Q가 진행 중이던 /authorize를 이어서 완료", ctl.blocked ? "BLOCKED" : "INFO", ctl.blocked ?? `완료=${ctl.done} ${ctl.note}`);
    const r = await run(true);
    if (r.blocked) rec("B-PQ-3 P의 재연결·재동의·해제가 진행 중인 Q에 영향을 주지 않음(Q 완료 200, sub=Q)", "BLOCKED", `확인 불가: ${r.blocked}`);
    else ok("B-PQ-3 P의 재연결·재동의·해제가 진행 중인 Q에 영향을 주지 않음(Q 완료 200, sub=Q)", r.done, `${r.note} 대조 완료=${ctl.done ?? "-"}(대조도 완료되지 않으면 이 FAIL의 원인이 P 개입인지 가를 수 없다)`);
  });

  // ---- B-GEN-CHANGE-CODE: 동의 세대가 실제로 바뀐 뒤(해제 → 재연결) 먼저 받은 미교환 코드는 400 invalid_grant ----
  // B-OWNER E-1의 옛 기대(세대 전환 뒤 옛 코드 무효)를 세대가 확실히 바뀌는 경로(해제 consume 뒤 재연결)로 계속 확인한다.
  await guard("B-GEN-CHANGE-CODE", async () => {
    const G = newUser(); await registerVerified(G);
    const c1 = await obtainCode(G);
    if (!c1.code) return rec("B-GEN-CHANGE-CODE", "BLOCKED", "확인 불가: 첫 코드 발급 불가");
    const d = await prepareDisconnect(G);
    if (d.err) return rec("B-GEN-CHANGE-CODE", "BLOCKED", `확인 불가: 해제 준비 실패 ${d.err}`);
    const cs = await d.consume();
    const c2 = await obtainCode(G);
    if (!c2.code) return rec("B-GEN-CHANGE-CODE", "BLOCKED", `확인 불가: 재연결 코드 없음(해제=${cs.status})`);
    const old = await exch(c1.code, c1.pk);
    rec("B-GEN-CHANGE-CODE 해제 → 재연결(세대 전환) 뒤 먼저 받은 미교환 코드는 400 invalid_grant", cs.status === 200 && old.status === 400 && old.json?.error === "invalid_grant" ? "PASS" : "FAIL", `해제=${cs.status}/${cs.json?.status ?? cs.json?.error ?? "-"} 옛 코드 교환=${old.status}/${old.json?.error ?? "-"} 재연결 코드=발급`);
  });

  // ---- B-REVOKE-RACE: 재동의와 동의 철회 경쟁 ----
  // 사용자 R의 기존 토큰(Grant g1)이 있는 상태에서 철회(disconnect consume)와 재연결(재동의)을 동시에 한다. 철회 뒤 g1의 Access와 Refresh는 거부되어야 한다.
  await guard("B-REVOKE-RACE", async () => {
    const R = newUser(); await registerVerified(R);
    const c1 = await obtainCode(R);
    if (!c1.code) return rec("B-REVOKE-RACE", "BLOCKED", "확인 불가: 코드 발급 불가");
    const t1 = await exch(c1.code, c1.pk);
    if (t1.status !== 200) return rec("B-REVOKE-RACE", "BLOCKED", `확인 불가: 첫 토큰 교환 ${t1.status}`);
    const pre = await F.mcpCall(t1.json.access_token, rpc(30, "tools/list"));
    const d = await prepareDisconnect(R);
    if (d.err) return rec("B-REVOKE-RACE", "BLOCKED", `확인 불가: ${d.err}`);
    const [cs, rc] = await Promise.all([d.consume(), obtainCode(R)]); // 철회 확정과 재동의 흐름을 동시에
    await F.sleep(500);
    const mcpAfter = await F.mcpCall(t1.json.access_token, rpc(31, "tools/list"));
    const rfAfter = await refresh(t1.json.refresh_token);
    if (cs.status !== 200 || cs.json?.status !== "completed") return rec("B-REVOKE-RACE", "BLOCKED", `확인 불가: 철회가 완료되지 않음 consume=${cs.status}/${cs.json?.status ?? cs.json?.error ?? "-"}`);
    ok("B-REVOKE-RACE 재동의와 철회가 경쟁해도 철회 뒤 이전 Grant의 Access·Refresh가 거부됨", pre.status === 200 && mcpAfter.status === 401 && rfAfter.status === 400, `철회 전 MCP=${pre.status} consume=${cs.status}/${cs.json?.status} 철회 뒤 MCP=${mcpAfter.status} refresh=${rfAfter.status} 동시 재동의 흐름 코드=${rc.code ? "발급" : "없음"}`);
  });

  // ---- B-REPLAY: 이전 AuthTx·LoginOnce 1회 표식 재사용 거부 ----
  // 첫 흐름에서 실제로 쓰인 로그인 콜백 요청(/oauth/login/callback?nonce=…)을 흐름이 끝난 뒤 같은 브라우저로 다시 보낸다. 새 코드가 나오면 안 된다. nonce 값은 출력하지 않는다.
  await guard("B-REPLAY", async () => {
    const S = newUser(); await registerVerified(S);
    H.callbackUrls.length = 0;
    const sc = await obtainCode(S);
    const cb = H.callbackUrls[0];
    if (!sc.code || !cb) return rec("B-REPLAY", "BLOCKED", `확인 불가: 흐름 완료=${!!sc.code} 콜백 요청 관측=${!!cb}`);
    const lo0 = await countModel("LoginOnce");
    const rp = await H.replayCallback(cb);
    const lo1 = await countModel("LoginOnce");
    const rejected = !rp.code && (rp.sawClaude || rp.statuses.some((x) => x >= 400));
    if (rp.code) rec("B-REPLAY 완료된 흐름의 로그인 콜백(AuthTx·LoginOnce 표식) 재생이 거부됨", "FAIL", `재생으로 새 코드가 발급됨 oauth=${rp.statuses.join(">")} LoginOnce ${lo0}->${lo1}`);
    else if (rejected) rec("B-REPLAY 완료된 흐름의 로그인 콜백(AuthTx·LoginOnce 표식) 재생이 거부됨", "PASS", `코드 없음 oauth=${rp.statuses.join(">")} claude.ai 오류 리다이렉트=${rp.sawClaude}(error=${rp.error ?? "-"}) 화면=${rp.text} LoginOnce ${lo0}->${lo1}`);
    else rec("B-REPLAY 완료된 흐름의 로그인 콜백(AuthTx·LoginOnce 표식) 재생이 거부됨", "UNKNOWN", `확인 불가: 재생 요청의 결과를 관측하지 못함 oauth=${rp.statuses.join(">") || "-"} 화면=${rp.text}`);
  });

  // ---- B-ENUM: 계정 열거 방지(로그인·재발급·코드 제출의 응답 차이). 가입은 B-F1a~f가 확인한다. ----
  await guard("B-ENUM", async () => {
    const V = await F.newVerifiedUser(); // 존재하는 인증 완료 계정
    const sfx = randomBytes(4).toString("hex"), pw = `Pw-${randomBytes(9).toString("base64url")}!`;
    const U = { loginId: `en-${sfx}`, email: `en-${sfx}@example.test`, password: pw };
    const su = await F.apiPost("/signup", U); // 존재하는 미인증 계정
    const G = { loginId: `ghost-${sfx}`, password: pw }; // 없는 계정
    const same = (a, b) => a.status === b.status && a.text === b.text;
    const valid = (...rs) => rs.every((r) => typeof r.status === "number" && r.status > 0 && typeof r.text === "string");
    const l1 = await F.apiPost("/session/login", { loginId: V.loginId, password: `${pw}x` }), l2 = await F.apiPost("/session/login", { loginId: G.loginId, password: pw });
    const q1 = await F.apiPost("/email-verification/request", { loginId: U.loginId }), q2 = await F.apiPost("/email-verification/request", { loginId: G.loginId });
    const c1 = await F.apiPost("/email-verification/confirm", { loginId: U.loginId, code: "000000" }), c2 = await F.apiPost("/email-verification/confirm", { loginId: G.loginId, code: "000000" });
    const row = (id, a, b, label) => (su.status === 201 && valid(a, b)) ? ok(id, same(a, b), `${label}: 존재=${a.status} ${a.text.slice(0, 80)} / 없음=${b.status} ${b.text.slice(0, 80)}`) : rec(id, "BLOCKED", `확인 불가: 응답을 얻지 못함(가입=${su.status})`);
    row("B-ENUM-1 로그인: 존재하는 계정(틀린 비밀번호)과 없는 계정의 응답이 같음", l1, l2, "로그인");
    row("B-ENUM-2 인증 코드 재발급 요청: 존재하는 미인증 계정과 없는 계정의 응답이 같음", q1, q2, "재발급");
    row("B-ENUM-3 인증 코드 제출(틀린 코드): 존재하는 미인증 계정과 없는 계정의 응답이 같음", c1, c2, "코드 제출");
  });

  // ---- 속도 제한 ----
  rec("B-RATE API Gateway 스로틀·속도 제한", "NOT_RUN", "로컬 API Gateway 대역은 스로틀을 재현하지 못한다(DEV E2E 항목). 앱 계층 잠금(시도 상한, 재발급 쿨다운)은 B-LOCK이 확인한다.");
  rec("B-REFRESH-REGRESSION Refresh rotation·reuse 회귀(재사용 안내)", "INFO", "이 실행기에서 새로 만들지 않았다. auth-e2e의 A6(회전), F6(옛 refresh 재사용 거부), F6b(가족 폐기), F4a(동시 8회 중 1회 성공)와 browser-full의 B-N8, B-F2a~c가 이미 확인한다(재사용).");
}
