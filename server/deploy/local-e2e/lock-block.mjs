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
