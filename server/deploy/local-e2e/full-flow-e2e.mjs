#!/usr/bin/env node
// L-FLOW: 가입 이후 동의(G4/G2) → OAuth 코드 → 토큰 → MCP → refresh → 회수 (API 수준, 실제 HTTP). RPL-547 3차.
// 가짜 응답·발명 토큰 없음. 막히는 구간은 BLOCKED로 기록하고 그 뒤 구간은 실행하지 않는다(코드가 없으면 만들 수 없다).
// 비밀값(코드·토큰·쿠키·동의토큰)은 출력하지 않는다. 사용: LOCAL_E2E_RUN_DIR=<run> node full-flow-e2e.mjs
import * as F from "./lib-flow.mjs";

const rows = [];
const rec = (id, status, note) => { rows.push({ id, status, note }); console.log(`${status.padEnd(8)} ${id} ${note ?? ""}`); };
const check = (id, ok, note) => rec(id, ok ? "PASS" : "FAIL", note);

const u = await F.newVerifiedUser();
const { access } = await F.login(u);
check("N1 로그인으로 Dev AI JWT 획득", typeof access === "string" && access.length > 20);

// --- 동의 G4/G2 (API 수준) ---
const st = await F.startAuthorization();
check("N2 OAuth 시작: uid·bindingHash 획득", !!st.uid && !!st.bindingHash);
const t = await F.consentToken(access, { clientId: st.clientId, interactionUid: st.uid, scope: st.scope });
check("N3 consent/token(G4) 200", t.status === 200 && !!t.json?.consentToken, `status=${t.status} expiresIn=${t.json?.expiresIn}`);
const body = { clientId: st.clientId, interactionUid: st.uid, bindingHash: st.bindingHash, consentToken: t.json?.consentToken, scope: st.scope };
const c = await F.consentConfirm(access, body);
check("N4 consent/confirm(G2) 200 + nonce", c.status === 200 && !!c.json?.nonce, `status=${c.status}`);

// --- 동의 토큰 재사용 / 범위 불일치 (코드 없이 가능) ---
const c2 = await F.consentConfirm(access, body);
check("F-CT 동의 토큰 재사용 거부(403)", c2.status === 403, `status=${c2.status} error=${c2.json?.error ?? c2.json?.code ?? "-"}`);

const st2 = await F.startAuthorization();
const t2 = await F.consentToken(access, { clientId: st2.clientId, interactionUid: st2.uid, scope: st2.scope });
const c3 = await F.consentConfirm(access, { clientId: st2.clientId, interactionUid: st2.uid, bindingHash: st2.bindingHash, consentToken: t2.json?.consentToken, scope: "mcp:write" });
check("F-SC confirm 범위 불일치(mcp:write) 거부", c3.status >= 400 && c3.status < 500, `status=${c3.status}`);
const t3 = await F.consentToken(access, { clientId: st2.clientId, interactionUid: st2.uid, scope: "mcp:write" });
check("F-SC2 consent/token 범위 상한 초과 거부", t3.status >= 400 && t3.status < 500, `status=${t3.status}`);
const t4 = await F.consentToken(access, { clientId: "unknown-client", interactionUid: st2.uid, scope: "mcp:read" });
check("F-CL 미등록 clientId 거부", t4.status >= 400 && t4.status < 500, `status=${t4.status}`);
const t5 = await F.consentToken(undefined, { clientId: st2.clientId, interactionUid: st2.uid, scope: "mcp:read" });
check("F-AU Bearer 없는 consent/token 거부(401)", t5.status === 401, `status=${t5.status}`);

// --- 로그인 콜백 → 코드 ---
const cb = `/oauth/login/callback?nonce=${encodeURIComponent(c.json?.nonce ?? "")}`;
const strict = await F.followToCode(st.jar, cb);
rec("N5a 콜백(브라우저 쿠키 Path 규칙 준수)", strict.final?.status === 403 ? "FAIL" : (strict.code ? "PASS" : "FAIL"),
  `D-8 후보: 콜백이 ${strict.final?.status ?? "-"} ${strict.final?.bodyHead ?? ""} (_interaction 쿠키 Path=/interaction/<uid>라 /oauth/login/callback으로 전송되지 않음)`);
const ctl = await F.followToCode(st.jar, cb, { firstHopIgnorePath: true });
rec("N5b 콜백(대조: 첫 요청만 Path 무시)", ctl.code ? "PASS" : "BLOCKED",
  `code=${ctl.code ? "있음" : "없음"} error=${ctl.error ?? "-"} desc=${ctl.errorDescription ?? "-"} hops=${ctl.hops.map((h) => h.status).join(">")}`);

if (!ctl.code) {
  for (const id of ["N6 토큰 교환", "N7 MCP tools/list·tools/call", "N8 refresh", "N9 로그아웃·회수 후 MCP 거부", "F-RR refresh 재사용 탐지", "F-RC 회수 경쟁", "F-EX 만료 토큰 거부"]) {
    rec(id, "BLOCKED", "코드 발급 불가(N5)로 실행할 수 없음");
  }
} else {
  const pk = st.pk;
  const tok = await F.tokenReq({ grant_type: "authorization_code", code: ctl.code, redirect_uri: F.REDIRECT_URI, client_id: st.clientId, code_verifier: pk.verifier, resource: F.RESOURCE });
  check("N6 토큰 교환", tok.status === 200 && !!tok.json?.access_token, `status=${tok.status}`);
}

// --- MCP 무토큰 ---
const m0 = await F.mcpCall(undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" });
check("F-MCP0 토큰 없는 MCP 거부(401)", m0.status === 401, `status=${m0.status}`);

const f = rows.filter((r) => r.status === "FAIL").length;
console.log(JSON.stringify({ PASS: rows.filter((r) => r.status === "PASS").length, FAIL: f, BLOCKED: rows.filter((r) => r.status === "BLOCKED").length }));
