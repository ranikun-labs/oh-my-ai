// B-LOCK: 인증 코드 시도 상한 뒤 임시 제한(인증 API 998210e) 시나리오 (RPL-547). browser-full-e2e.mjs와 lock-e2e.mjs(단독 실행)가 같이 쓴다.
// 시도 상한 도달 -> 맞는 코드도 거부 -> 재발급해도 메일이 늘지 않음. 15분(기본 900초) 경과는 시간을 앞당길 수 없어 INFO다.
// 인증 서버를 ATTEMPT_LOCKOUT_SECONDS(짧은 값)로 띄우고 같은 값을 실행기에도 주면 경과 뒤 재발급·인증까지 실제로 확인한다(기본값 검증은 아니다).
// 거짓 PASS 방지: 우편함에서 실제 코드를 못 꺼냈거나 카운터 조회가 실패(-1)하면 B-LOCK-2~5를 BLOCKED로 기록한다(null 코드 거부나 -1===-1 비교가 PASS로 새지 않게).
export async function runLock({ F, rec, ok, peek, counts, newUser, blocked }) {
  const L = newUser();
  await F.apiPost("/signup", L);
  await F.apiPost("/email-verification/request", { loginId: L.loginId });
  const real = await peek(L.email);
  const c0 = await counts(L.email);
  const maxAttempts = Number(process.env.MAX_ATTEMPTS ?? 5);
  const cooldown = Number(process.env.RESEND_COOLDOWN_SECONDS ?? 1); // run-identity.sh 기본값과 같다. 서버와 같은 값을 줘야 한다
  const wrong = real === "000000" ? "111111" : "000000";
  const wrongs = [];
  for (let i = 0; i < maxAttempts; i++) wrongs.push((await F.apiPost("/email-verification/confirm", { loginId: L.loginId, code: wrong })).status);
  const usable = typeof real === "string" && real.length > 0 && c0.sent >= 0 && c0.notice >= 0;
  ok("B-LOCK-1 틀린 코드를 시도 상한(MAX_ATTEMPTS)만큼 제출하면 모두 거부(우편함에서 실제 코드를 꺼냈고 카운터가 0 이상일 때만 의미가 있음)", usable && wrongs.every((x) => x >= 400), `상한=${maxAttempts} 응답=${wrongs.join(",")} 실제 코드 확보=${typeof real === "string"} 카운터 sent=${c0.sent}`);
  if (!usable) { blocked(["B-LOCK-2", "B-LOCK-3", "B-LOCK-4", "B-LOCK-5"], "우편함에서 실제 코드를 꺼내지 못했거나 카운터 조회 실패(거짓 PASS 방지)"); return; }
  const good = await F.apiPost("/email-verification/confirm", { loginId: L.loginId, code: real });
  ok("B-LOCK-2 상한 도달 뒤에는 맞는 코드(우편함에서 꺼낸 실제 코드)도 거부", good.status >= 400, `status=${good.status}`);
  await F.sleep((cooldown + 1) * 1000); // 재발급 쿨다운(RESEND_COOLDOWN_SECONDS)을 넘긴다. 쿨다운이 아니라 임시 제한 때문에 막히는지 보기 위함이다.
  const re = await F.apiPost("/email-verification/request", { loginId: L.loginId });
  const c1 = await counts(L.email);
  const peek1 = await peek(L.email);
  if (c1.sent < 0) { blocked(["B-LOCK-3", "B-LOCK-4", "B-LOCK-5"], "재발급 뒤 카운터 조회 실패"); return; }
  ok("B-LOCK-3 임시 제한 중 재발급 요청에도 새 메일이 나가지 않고 코드가 그대로임", c1.sent === c0.sent && peek1 === real, `재발급 응답=${re.status} 메일 수 ${c0.sent}->${c1.sent} 대기=${cooldown + 1}초(쿨다운 ${cooldown}초)`);
  const good2 = await F.apiPost("/email-verification/confirm", { loginId: L.loginId, code: real });
  ok("B-LOCK-4 재발급 요청 뒤에도 맞는 코드가 거부됨(재발급으로 제한이 풀리지 않음)", good2.status >= 400, `status=${good2.status}`);
  const lockSec = Number(process.env.ATTEMPT_LOCKOUT_SECONDS ?? 0);
  if (lockSec > 0 && lockSec <= 120) {
    await F.sleep((lockSec + 2) * 1000);
    await F.apiPost("/email-verification/request", { loginId: L.loginId });
    const c2 = await counts(L.email);
    const fresh = await peek(L.email);
    if (c2.sent < 0 || fresh === null) { blocked(["B-LOCK-5"], "경과 뒤 우편함·카운터 조회 실패"); return; }
    const done = fresh !== real ? await F.apiPost("/email-verification/confirm", { loginId: L.loginId, code: fresh }) : { status: 0 };
    ok(`B-LOCK-5 임시 제한 경과(서버를 ${lockSec}초로 줄여 띄운 구성) 뒤 새 코드 발급·인증 성공`, c2.sent === c1.sent + 1 && done.status === 200, `메일 수 ${c1.sent}->${c2.sent} 새 코드 인증=${done.status}(기본 900초 값 검증은 아니다)`);
  } else rec("B-LOCK-5 15분(900초) 경과 뒤 새 코드 발급·재시도", "INFO", "시간을 앞당길 수 없어 이번 실행에서 확인하지 않음. 서버·실행기에 ATTEMPT_LOCKOUT_SECONDS를 줄여 주면 경과 구간만 별도로 확인할 수 있다");
}

// B-LOGIN-LOCK: 로그인 비밀번호 실패 10회 → 900초 잠금(인증 API a7ca0e6). 원자 예약이라 상한에 닿은 뒤(11번째부터)는 맞는 비밀번호도 거부된다.
// 기본 상한은 서버 기본값(loginFailureLimit=10)을 쓴다. 다른 값으로 띄웠다면 LOGIN_FAILURE_LIMIT로 같은 값을 준다. 900초 경과는 시간을 앞당길 수 없어 INFO다.
export async function runLoginLock({ F, rec, ok, peek, newUser, blocked }) {
  const limit = Number(process.env.LOGIN_FAILURE_LIMIT ?? 10);
  const verified = async () => {
    const u = newUser();
    await F.apiPost("/signup", u);
    await F.apiPost("/email-verification/request", { loginId: u.loginId });
    const code = await peek(u.email);
    if (typeof code !== "string" || code === "") return null;
    const c = await F.apiPost("/email-verification/confirm", { loginId: u.loginId, code });
    return c.status === 200 ? u : null;
  };
  const wrongPw = (u) => F.apiPost("/session/login", { loginId: u.loginId, password: `${u.password}-x` });
  const U = await verified(); const W = await verified(); const V = await verified();
  if (!U || !W || !V) return blocked(["B-LOGIN-LOCK-1", "B-LOGIN-LOCK-2", "B-LOGIN-LOCK-3"], "확인 불가: 인증된 시험 계정을 만들지 못함(우편함 코드 없음 또는 인증 실패)");
  const ctl = await F.apiPost("/session/login", { loginId: U.loginId, password: U.password });
  const seq = [];
  for (let i = 0; i < limit; i++) seq.push((await wrongPw(U)).status);
  const after = await F.apiPost("/session/login", { loginId: U.loginId, password: U.password });
  ok(`B-LOGIN-LOCK-1 틀린 비밀번호 ${limit}회 뒤(${limit + 1}번째) 맞는 비밀번호도 거부됨`, ctl.status === 200 && seq.every((x) => x === 401) && after.status >= 400 && after.status !== 200, `대조(맞는 비밀번호, 실패 전)=${ctl.status} 실패 응답=${seq.join(",")} 상한 뒤 맞는 비밀번호=${after.status}`);
  const other = await F.apiPost("/session/login", { loginId: V.loginId, password: V.password });
  ok("B-LOGIN-LOCK-2 잠금은 그 계정만이다(다른 계정의 맞는 비밀번호는 200)", other.status === 200, `다른 계정=${other.status}`);
  // 원자 예약: 틀린 비밀번호를 동시에 보낸다. 동시 경쟁으로 일부가 503(경합, 실패로 세지 않음)이 될 수 있어(13차 첫 관측: 10건 중 401 9 + 503 1 → 아직 9회라 맞는 비밀번호 200은 제품 설계상 정상),
  // 401 응답(실패로 센 시도 또는 이미 잠금)이 합계 상한 이상이 될 때까지 최대 3번 동시에 보낸다. 합계가 상한 이상이면 이후 맞는 비밀번호는 거부되어야 한다.
  let ok401 = 0, c503 = 0; const bursts = [];
  for (let b = 0; b < 3 && ok401 < limit; b++) {
    const par = await Promise.all(Array.from({ length: limit }, () => wrongPw(W)));
    ok401 += par.filter((r) => r.status === 401).length; c503 += par.filter((r) => r.status === 503).length;
    bursts.push(par.map((r) => r.status).join(","));
  }
  const afterW = await F.apiPost("/session/login", { loginId: W.loginId, password: W.password });
  if (ok401 < limit) rec("B-LOGIN-LOCK-3 틀린 비밀번호를 동시에 보내도 이후 맞는 비밀번호는 거부됨(원자 예약)", "UNKNOWN", `확인 불가: 3번 동시 전송에도 401 합계가 상한 미만(${ok401}<${limit}). 응답=${bursts.join(" | ")} 이후=${afterW.status}`);
  else ok(`B-LOGIN-LOCK-3 틀린 비밀번호를 동시에 보내 401 합계가 상한(${limit}) 이상이 된 뒤 맞는 비밀번호는 거부됨(원자 예약)`, afterW.status >= 400 && afterW.status !== 200, `동시 응답=${bursts.join(" | ")} 401 합계=${ok401} 이후 맞는 비밀번호=${afterW.status}`);
  rec("B-LOGIN-LOCK-3-OBS 동시 틀린 비밀번호 요청 중 503(경합) 건수(관측)", "INFO", `503=${c503}건(전체 동시 요청 중). 503은 실패로 세지 않으므로 상한 도달이 한 번 더 늦어진다. 제품이 의도한 경합 응답인지는 인증 API 검수 판단 대기`);
  rec("B-LOGIN-LOCK-4 900초 경과 뒤 로그인 재허용", "INFO", "시간을 앞당길 수 없어 이번 실행에서 확인하지 않음(경과 구간은 서버 LOGIN_LOCKOUT 설정을 줄여야 확인 가능)");
}

// 14차 잠금 만료 보강: 잠금 시간을 줄인 별도 기동(LOGIN_LOCKOUT_SECONDS / ATTEMPT_LOCKOUT_SECONDS, 기본 꺼짐)에서 경과 뒤 재허용을 실제로 확인한다.
// 확인하는 것은 "설정값 N초로 단축한 기동에서의 경과 동작"이며 900초 자체 경과가 아니다. 서버를 N초로 띄우지 않았으면(900초면) 만료 확인이 실패하므로 값 불일치가 PASS로 새지 않는다.
const SHORT_OK = (n) => Number.isFinite(n) && n >= 5 && n <= 60;
export async function runLockExpire({ F, rec, ok, peek, counts, newUser, blocked }) {
  const loginSec = Number(process.env.LOGIN_LOCKOUT_SECONDS ?? 0);
  const attemptSec = Number(process.env.ATTEMPT_LOCKOUT_SECONDS ?? 0);
  const limit = Number(process.env.LOGIN_FAILURE_LIMIT ?? 10);
  const maxAttempts = Number(process.env.MAX_ATTEMPTS ?? 5);
  const cooldown = Number(process.env.RESEND_COOLDOWN_SECONDS ?? 1);
  const verified = async () => {
    const u = newUser();
    await F.apiPost("/signup", u);
    await F.apiPost("/email-verification/request", { loginId: u.loginId });
    const code = await peek(u.email);
    if (typeof code !== "string" || code === "") return null;
    const c = await F.apiPost("/email-verification/confirm", { loginId: u.loginId, code });
    return c.status === 200 ? u : null;
  };
  const LI = "B-LOGIN-LOCK-EXPIRE 로그인 잠금 경과 뒤 재허용", AT = "B-LOCK-EXPIRE 인증 코드 시도 잠금 경과 뒤 재발송·인증";
  // ---- 로그인 잠금 ----
  if (!SHORT_OK(loginSec)) rec(LI, "NOT_RUN", `LOGIN_LOCKOUT_SECONDS가 없거나 범위(5~60) 밖(${process.env.LOGIN_LOCKOUT_SECONDS ?? "미지정"}): 단축 기동이 아니다`);
  else {
    const U = await verified();
    if (!U) rec(LI, "BLOCKED", "확인 불가: 인증된 시험 계정을 만들지 못함");
    else {
      const login = (pw) => F.apiPost("/session/login", { loginId: U.loginId, password: pw });
      const wrong = `${U.password}-x`;
      const ctl = await login(U.password);
      const seq = []; for (let i = 0; i < limit; i++) seq.push((await login(wrong)).status);
      const t0 = Date.now();
      const locked = await login(U.password);
      await F.sleep(loginSec * 1000 + 2000 - (Date.now() - t0));
      const after = await login(U.password); // 경과 뒤 맞는 비밀번호
      const w1 = await login(wrong); const ok1 = await login(U.password); // 카운터 초기화: 틀린 1회 뒤 맞는 것이 200
      const note = `설정값 ${loginSec}초로 단축한 기동에서 확인; 900초 자체 경과는 아님. 대조(실패 전)=${ctl.status} 실패 응답=${seq.join(",")} 잠금 직후 맞는 비밀번호=${locked.status} ${loginSec + 2}초 경과 뒤=${after.status} 이후 틀린 1회=${w1.status} 뒤 맞는 비밀번호=${ok1.status}`;
      ok(`${LI}(맞는 비밀번호 잠금 직후 거부 → 경과 뒤 200 → 틀린 1회 뒤 맞는 비밀번호 200으로 카운터 초기화)`, ctl.status === 200 && seq.every((x) => x === 401) && locked.status >= 400 && locked.status !== 200 && after.status === 200 && w1.status === 401 && ok1.status === 200, note);
    }
  }
  // ---- 인증 코드 시도 잠금 ----
  if (!SHORT_OK(attemptSec)) rec(AT, "NOT_RUN", `ATTEMPT_LOCKOUT_SECONDS가 없거나 범위(5~60) 밖(${process.env.ATTEMPT_LOCKOUT_SECONDS ?? "미지정"}): 단축 기동이 아니다`);
  else if (attemptSec <= cooldown + 2) blocked([AT], "확인 불가: 잠금 시간이 재발급 쿨다운 대기와 겹쳐 쿨다운과 잠금을 가를 수 없다");
  else {
    const L = newUser();
    await F.apiPost("/signup", L);
    await F.apiPost("/email-verification/request", { loginId: L.loginId });
    const real = await peek(L.email); const c0 = await counts(L.email);
    if (typeof real !== "string" || real === "" || c0.sent < 0) blocked([AT], "확인 불가: 우편함 코드 또는 카운터를 얻지 못함(거짓 PASS 방지)");
    else {
      const bad = real === "000000" ? "111111" : "000000";
      const wrongs = []; for (let i = 0; i < maxAttempts; i++) wrongs.push((await F.apiPost("/email-verification/confirm", { loginId: L.loginId, code: bad })).status);
      const t0 = Date.now();
      const good = await F.apiPost("/email-verification/confirm", { loginId: L.loginId, code: real });
      await F.sleep((cooldown + 1) * 1000);
      await F.apiPost("/email-verification/request", { loginId: L.loginId }); // 경과 전 재발송 요청
      const c1 = await counts(L.email); const same = await peek(L.email);
      await F.sleep(attemptSec * 1000 + 2000 - (Date.now() - t0));
      await F.apiPost("/email-verification/request", { loginId: L.loginId }); // 경과 뒤 재발송
      const c2 = await counts(L.email); const fresh = await peek(L.email);
      const done = typeof fresh === "string" && fresh !== "" && fresh !== real ? await F.apiPost("/email-verification/confirm", { loginId: L.loginId, code: fresh }) : { status: 0 };
      const note = `설정값 ${attemptSec}초로 단축한 기동에서 확인; 900초 자체 경과는 아님. 시도 초과 응답=${wrongs.join(",")} 잠금 중 맞는 코드=${good.status} 경과 전 재발송 뒤 메일 수 ${c0.sent}->${c1.sent} 코드 유지=${same === real} 경과 뒤 메일 수 ${c1.sent}->${c2.sent} 새 코드=${typeof fresh === "string" && fresh !== real} 새 코드 인증=${done.status}`;
      ok(`${AT}(경과 전 재발송 거부 → 경과 뒤 새 코드 발급·인증 200)`, wrongs.every((x) => x >= 400) && good.status >= 400 && c1.sent === c0.sent && same === real && c2.sent === c1.sent + 1 && done.status === 200, note);
    }
  }
}
