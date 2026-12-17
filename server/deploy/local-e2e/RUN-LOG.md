# 브라우저 전체 실행 로그 요약 (RPL-547, 13차 재실행, 하네스 HEAD c9c245f475588baaea796d83172f6258a80f8e5b 작업 트리 깨끗함, 2026-12-17T17:15:48.833Z)
비밀값(토큰·코드·쿠키·동의토큰)은 넣지 않았다. URL의 code·nonce는 가렸다. 재동의 URL 설정: https://devai.ranikunlabs.com/reconsent
Identity 기동 방식: lambda (lambda=우회 없음, bypass=D-6 우회 경로)

```
PASS     B-N1 가입 + 이메일 인증(하네스 우편함 진단 경로로 코드 조회) | signup=201 {"status":"verification_required"} verify=200
PASS     B-F1a 중복 이메일 가입 응답이 새 가입 응답과 같음(상태·본문, 계정 존재 비노출) | 새 가입=201 {"status":"verification_required"} / 중복 이메일=201 {"status":"verification_required"}
PASS     B-F1b 중복 이메일: DEV 우편함 noticeCount가 1 늘어남 | notice 0->1 sent 1->1
PASS     B-F1c 중복 이메일 쪽 자격(로그인 ID·비밀번호)으로 인증·로그인 불가(두 번째 계정 미생성) | 인증 코드 제출=400 로그인=401 인증 메일 수 1->1
PASS     B-F1d 중복 로그인 ID 가입 응답이 새 가입 응답과 같음(상태·본문) | 새 가입=201 {"status":"verification_required"} / 중복 로그인 ID=201 {"status":"verification_required"}
PASS     B-F1e 중복 로그인 ID: 제출한 이메일의 DEV 우편함 noticeCount가 1 늘어남 | notice 0->1 sent 0->0
PASS     B-F1f 중복 로그인 ID 쪽 자격으로 로그인 불가·기존 계정 자격은 그대로·새 이메일로 인증 코드 미발송 | 새 비밀번호 로그인=401 기존 자격 로그인=200 새 이메일 인증 메일 수 0->0
PASS     B-N2 FE 로그인 화면 입력 + 동의 화면 허용 클릭 + 세 API(login, consent/token, consent/confirm) 200 | steps=login,consent api=POST api/api/v1/auth/dev-ai/session/login 200 | POST api/api/v1/auth/dev-ai/consent/token 200 | POST api/api/v1/auth/dev-ai/consent/confirm 200 | GET oauth/oauth/login/callback 303
  [원문 체인 (i)] GET oauth.devai.ranikunlabs.com/authorize?client_id=local-e2e-test-client&response_type=code&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback&scope=mcp%3Aread&resource=https%3A%2F%2Fmcp.devai.ranikunlabs.com%2Fmcp&code_challenge=9LXxEBSXkZ6w8VX6W2i_d3m-GmRW3L6Tf2I_paKBex8&code_challenge_method=S256&state=first -> GET oauth.devai.ranikunlabs.com/interaction/1YdSHLsN_Cp-kwearS64Hh6THdgbbeM9LhI1vMYCfXM -> GET oauth.devai.ranikunlabs.com/oauth/login/callback?nonce=%3C%EA%B0%80%EB%A6%BC%3E -> GET oauth.devai.ranikunlabs.com/authorize/1YdSHLsN_Cp-kwearS64Hh6THdgbbeM9LhI1vMYCfXM -> GET oauth.devai.ranikunlabs.com/interaction/DaZ4OVPxmR6dQ_siF-6Dml5LUMf5gawUxV9jwOuj5jW -> GET oauth.devai.ranikunlabs.com/authorize/DaZ4OVPxmR6dQ_siF-6Dml5LUMf5gawUxV9jwOuj5jW -> GET claude.ai/api/mcp/auth_callback?code=%3C%EA%B0%80%EB%A6%BC%3E&state=first&iss=https%3A%2F%2Foauth.devai.ranikunlabs.com
PASS     B-N5b-1i 첫 흐름 (i) 13차 기대값: 로그인 + 명시 동의 뒤 같은 흐름이 state를 유지한 채 코드로 끝남(옛 기대 access_denied는 7db9d3b 이전 동작) | terminal=https://claude.ai/api/mcp/auth_callback?code=%3C%EA%B0%80%EB%A6%BC%3E&state=first&iss=https%3A%2F%2Foauth.devai.ranikunlabs.com error=- desc=- state=first oauth=303>302>303>303>303>303
  [원문 체인 (ii)] GET oauth.devai.ranikunlabs.com/interaction/DaZ4OVPxmR6dQ_siF-6Dml5LUMf5gawUxV9jwOuj5jW
INFO     B-N5b-1ii 첫 흐름 (ii) 이미 종료된 uid 재접근(INFO: 403은 계약 RC-2(c) 해당 판단, 독립 검수 대기) | terminal=- error=- state=- oauth=403
PASS     B-N6 /token 코드 교환(PKCE, resource) | status=200 err=- scope=mcp:read expires_in=1800
PASS     B-N7a MCP tools/list(토큰 사용) | status=200 tools=model_policy,tech_hive_check_draft,knowledge_resolve,harness_route,harness_procedure,harness_check wwwAuth=- body={"result":{"tools":[{"name":"model_policy","description":"승인된 모델 정책으로 역할·위험도에 맞는 기본 모델을 고르거나(default), 요청한 모델 조합이 허용되는지
PASS     B-N7b MCP tools/call 1건(스키마 기반 인자, isError!==true) | tool=harness_route args=request status=200
PASS     B-F6 잘못된 토큰 MCP 거부 | status=401
PASS     B-N8 OAuth refresh(회전) | status=200 err=- desc=-
PASS     B-F2a 회전된 이전 refresh 재사용 거부 | status=400 err=invalid_grant
PASS     B-F2b 재사용 탐지 뒤 새 refresh도 거부(Family 폐기) | status=400 err=invalid_grant
PASS     B-F2c Family 폐기 뒤 해당 access token의 MCP 호출(관측) | status=401
PASS     B-N8b Identity refresh(API 직접 호출: 실행기가 {} 본문을 붙여 호출. FE 클라이언트 경로 증명은 B-FE-REFRESH) | status=200
PASS     B-N9a 로그아웃 200(API 직접 호출: 실행기가 {} 본문을 붙여 호출. FE 클라이언트 경로 증명은 B-FE-LOGOUT) | status=200
PASS     B-N9b 로그아웃 뒤 Identity refresh 거부(API 직접 호출) | status=401
PASS     B-N9c 로그아웃 뒤에도 MCP 유지(계약 T58·DEC-159: 세션 분리) | before=200 after=200
PASS     B-N9d 로그아웃 뒤에도 OAuth refresh 유지(계약 T58·DEC-159) | status=200 err=-
PASS     B-OWNER B 발급 토큰의 계정이 로그인 사용자의 sub와 같음 | 새 토큰 항목=1 일치=1 교환 응답=200/-/-
PASS     B-F3a 동시 refresh 2건(같은 refresh token): 성공 최대 1건 | status=200,400 성공=1
INFO     B-F3b 경쟁 뒤 살아남은 refresh 상태(관측) | status=400 err=invalid_grant
PASS     B-OWNER C(seq) 발급 토큰의 계정이 로그인 사용자의 sub와 같음 | 새 토큰 항목=1 일치=1 교환 응답=200/-/-
PASS     B-D1 연결 해제 뒤 MCP·refresh 거부 | 해제 전 MCP=200 start=303 handoff=200 consume=200/completed 해제 뒤 MCP=401 refresh=400
PASS     B-OWNER C(race) 발급 토큰의 계정이 로그인 사용자의 sub와 같음 | 새 토큰 항목=1 일치=1 교환 응답=200/-/-
PASS     B-D2 회수 경쟁(해제 consume과 OAuth refresh 동시) | 해제 전 MCP=200 start=303 handoff=200 consume=200/completed 해제 뒤 MCP=401 refresh=- 동시refresh=200 동시refresh로 받은 토큰: MCP=401 refresh=400
PASS     B-OWNER D 발급 토큰의 계정이 로그인 사용자의 sub와 같음 | 새 토큰 항목=1 일치=1 교환 응답=200/-/-
PASS     B-F4 만료 access token 거부(저장 만료 필드를 직접 과거로 수정한 대체 절차) | before=200 수정 항목=1 after=401
INFO     B-OWNER-E-DIAG-1 두 /authorize 사이 E 상태(읽기 전용, 진단) | ec 직후: AuthorizationCode:13f721[grantId@EiKxtY] Consent:client[-] Grant:EiKxtY[-] Session:XsLdK0[-] | AuthTx=14 LoginOnce=0 LoginInteraction=7 Interaction=0 || ec2 직후: AuthorizationCode:13f721[grantId@EiKxtY] AuthorizationCode:999545[grantId@MIY61t] Consent:client[-] Grant:EiKxtY[-] Grant:MIY61t[-] Session:N7-SFR[-] Session:XsLdK0[-] | AuthTx=16 LoginOnce=0 LoginInteraction=8 Interaction=0 || 새 항목=6 사라진 항목=0
INFO     B-OWNER-E-DIAG-2 두 번째 /authorize가 로그인을 다시 요구했는가(진단) | ec 흐름 steps=login,consent oauth=303>302>303>303>303>303 / ec2 흐름 steps=login,consent 로그인 재요구=true 동의 재요구=true oauth=303>302>303>303>303>303 코드 발급=true error=-
INFO     B-OWNER-E-DIAG-6 두 /authorize 전후의 값(consentVersion, ClientEpoch, 세션 grantId. 읽기 전용, 진단) | 첫 /authorize 전: Consent[(없음)] ClientEpoch[(없음)] Session[(없음)] || ec 직후: Consent[consentVersion=hmYIeShA consentedAt=1797527636 속성=clientId+consentVersion+backlinkTracked+resource+consentRef+accountId+grantIds+changedBy+scope+consentedAt+changedAt] ClientEpoch[(없음)] Session[grantId=- 속성=accountId+uid+issuedAt+expiresAt] || ec2 직후: Consent[consentVersion=hmYIeShA consentedAt=1797527636 속성=clientId+consentVersion+backlinkTracked+resource+consentRef+accountId+grantIds+changedBy+scope+consentedAt+changedAt] ClientEpoch[(없음)] Session[grantId=- 속성=accountId+uid+issuedAt+expiresAt ; grantId=- 속성=accountId+uid+issuedAt+expiresAt]
PASS     B-OWNER E 발급 토큰의 계정이 로그인 사용자의 sub와 같음 | 새 토큰 항목=1 일치=1 교환 응답=200/-/-
PASS     B-F5 인증 코드 재사용 거부(교환에 성공한 ec2를 다시 사용) | 첫 교환=200 재사용=400 err=invalid_grant
PASS     B-F5b 코드 재사용 탐지 뒤 먼저 발급된 토큰 회수(관측) | 재사용 전=200 후=401
PASS     B-OWNER E-1 두 번째 인가 뒤 먼저 받은 미교환 코드(ec): 세대(에폭·consentVersion 둘 다 동일)가 같으면 유효하고 E 계정으로 교환됨(13차 기대값) | 교환=200/-(error_description 기록만: -) ec 항목 수=1 소비됨=1 / 소비 표시 대조(성공한 ec2 항목의 consumed 속성)=1/1 / 세대 전환=false(Epoch (없음) -> (없음), consentVersion consentVersion=hmYIeShA -> consentVersion=hmYIeShA) 새 토큰 항목=1 E 계정 일치=1
PASS     B-F7 resource 불일치 /token 거부 | status=400 err=invalid_target/resource indicator is missing, or unknown
INFO     B-OWNER-E-DIAG-7 마지막 상태의 값(읽기 전용, 진단) | Consent[consentVersion=hmYIeShA consentedAt=1797527636 속성=clientId+consentVersion+backlinkTracked+resource+consentRef+accountId+grantIds+changedBy+scope+consentedAt+changedAt] ClientEpoch[(없음)] Session[grantId=- 속성=accountId+uid+issuedAt+expiresAt ; grantId=- 속성=accountId+uid+issuedAt+expiresAt ; grantId=- 속성=accountId+uid+issuedAt+expiresAt]
INFO     B-PQ-1 대조: Q 개입 없이 P가 /authorize 시작 뒤 이어서 진행(진단) | 대조: P 시작 위치=devai.ranikunlabs.com/login Q 개입 없음 ClientEpoch (없음) -> (없음) P steps=login,consent P 종착=claude.ai code=true error=- desc=-
INFO     B-PQ-2 P가 /authorize를 시작한 사이 Q가 연결·재연결(재동의), 그 뒤 P가 이어서 진행(진단) | Q 개입: P 시작 위치=devai.ranikunlabs.com/login Q 연결=코드 재연결=코드 ClientEpoch (없음) -> (없음) P steps=login,consent P 종착=claude.ai code=true error=- desc=-
PASS     B-ACCT-SWITCH-SAFE 계정 전환 뒤 이전 계정 X로 코드·토큰이 발급되지 않음 | 로그아웃=200 로그인 요구=true steps=login,consent 코드 발급 대상=Y(새 로그인 계정) 세션 종료 확인 화면=- 동의 화면에 표시된 계정: X=false Y=false(동의 화면을 거치지 않았으면 둘 다 false)
PASS     B-ACCT-SWITCH-COMPLETE 계정 전환 뒤 새 계정 Y로 연결이 끝나고 토큰의 accountId가 Y의 sub와 같음 | 로그아웃=200 로그인 요구=true steps=login,consent 코드 발급 대상=Y(새 로그인 계정) 세션 종료 확인 화면=- 동의 화면에 표시된 계정: X=false Y=false(동의 화면을 거치지 않았으면 둘 다 false)
NOT_RUN  B-ACCT-SWITCH-NO 세션 종료 확인 화면에서 '아니오' 경로 | 세션 종료 확인 화면에 도달하지 않음
PASS     B-FE-LOGIN FE 클라이언트 login 함수(이후 단계의 전제) | 요청=POST 200 Content-Type=application/json 본문=55바이트
PASS     B-FE-REFRESH FE refreshSession() 실행: 실제 refresh 요청이 2xx이고 FE가 로그인 상태를 유지 | FE 반환=true/signed_in 네트워크=POST 200 Content-Type=application/json 본문=2바이트
PASS     B-FE-LOGOUT FE logout() 실행: 실제 logout 요청이 2xx | FE 반환=ok/- 로컬 상태=signed_out 네트워크=POST 200 Content-Type=application/json 본문=2바이트
PASS     B-FE-LOGOUT-FAMILY FE 로그아웃 뒤 옛 refresh 쿠키로 refresh 요청이 거부됨(서버 Family 폐기)(실행기 탐침, FE 경로 아님) | 대조(로그아웃 전 같은 탐침)=200 옛 쿠키 재사용(FE 로그아웃 뒤)=401 되돌린 쿠키 수=1 이름=__Secure-devai_refresh __Secure-devai_refresh 포함=true
INFO     B-PQ-3-CONTROL 대조: P 개입 없이 이력 있는 Q가 진행 중이던 /authorize를 이어서 완료 | 완료=true P 개입 없음 / Q 시작 위치=devai.ranikunlabs.com/login Q steps=login,consent Q 종착=claude.ai code=true error=- 교환=200/- 새 토큰 1개 중 Q 계정 1개
PASS     B-PQ-3 P의 재연결·재동의·해제가 진행 중인 Q에 영향을 주지 않음(Q 완료 200, sub=Q) | P 재연결=코드 P 해제=200/completed / Q 시작 위치=devai.ranikunlabs.com/login Q steps=login,consent Q 종착=claude.ai code=true error=- 교환=200/- 새 토큰 1개 중 Q 계정 1개 대조 완료=true(대조도 완료되지 않으면 이 FAIL의 원인이 P 개입인지 가를 수 없다)
PASS     B-GEN-CHANGE-CODE 해제 → 재연결(세대 전환) 뒤 먼저 받은 미교환 코드는 400 invalid_grant | 해제=200/completed 옛 코드 교환=400/invalid_grant 재연결 코드=발급
PASS     B-REVOKE-RACE 재동의와 철회가 경쟁해도 철회 뒤 이전 Grant의 Access·Refresh가 거부됨 | 철회 전 MCP=200 consume=200/completed 철회 뒤 MCP=401 refresh=400 동시 재동의 흐름 코드=발급
PASS     B-REPLAY 완료된 흐름의 로그인 콜백(AuthTx·LoginOnce 표식) 재생이 거부됨 | 코드 없음 oauth=403 claude.ai 오류 리다이렉트=false(error=-) 화면=연결이 완료되지 않았어요 Claude로 돌아가 다시 연결해 주세요. LoginOnce 0->0
PASS     B-ENUM-1 로그인: 존재하는 계정(틀린 비밀번호)과 없는 계정의 응답이 같음 | 로그인: 존재=401 {"error":"UNAUTHENTICATED"} / 없음=401 {"error":"UNAUTHENTICATED"}
PASS     B-ENUM-2 인증 코드 재발급 요청: 존재하는 미인증 계정과 없는 계정의 응답이 같음 | 재발급: 존재=202 {"status":"accepted"} / 없음=202 {"status":"accepted"}
PASS     B-ENUM-3 인증 코드 제출(틀린 코드): 존재하는 미인증 계정과 없는 계정의 응답이 같음 | 코드 제출: 존재=400 {"error":"INVALID_REQUEST"} / 없음=400 {"error":"INVALID_REQUEST"}
NOT_RUN  B-RATE API Gateway 스로틀·속도 제한 | 로컬 API Gateway 대역은 스로틀을 재현하지 못한다(DEV E2E 항목). 앱 계층 잠금(시도 상한, 재발급 쿨다운)은 B-LOCK이 확인한다.
INFO     B-REFRESH-REGRESSION Refresh rotation·reuse 회귀(재사용 안내) | 이 실행기에서 새로 만들지 않았다. auth-e2e의 A6(회전), F6(옛 refresh 재사용 거부), F6b(가족 폐기), F4a(동시 8회 중 1회 성공)와 browser-full의 B-N8, B-F2a~c가 이미 확인한다(재사용).
PASS     B-LOCK-1 틀린 코드를 시도 상한(MAX_ATTEMPTS)만큼 제출하면 모두 거부(우편함에서 실제 코드를 꺼냈고 카운터가 0 이상일 때만 의미가 있음) | 상한=5 응답=400,400,400,400,400 실제 코드 확보=true 카운터 sent=1
PASS     B-LOCK-2 상한 도달 뒤에는 맞는 코드(우편함에서 꺼낸 실제 코드)도 거부 | status=400
PASS     B-LOCK-3 임시 제한 중 재발급 요청에도 새 메일이 나가지 않고 코드가 그대로임 | 재발급 응답=202 메일 수 1->1 대기=2초(쿨다운 1초)
PASS     B-LOCK-4 재발급 요청 뒤에도 맞는 코드가 거부됨(재발급으로 제한이 풀리지 않음) | status=400
INFO     B-LOCK-5 15분(900초) 경과 뒤 새 코드 발급·재시도 | 시간을 앞당길 수 없어 이번 실행에서 확인하지 않음. 서버·실행기에 ATTEMPT_LOCKOUT_SECONDS를 줄여 주면 경과 구간만 별도로 확인할 수 있다
PASS     B-LOGIN-LOCK-1 틀린 비밀번호 10회 뒤(11번째) 맞는 비밀번호도 거부됨 | 대조(맞는 비밀번호, 실패 전)=200 실패 응답=401,401,401,401,401,401,401,401,401,401 상한 뒤 맞는 비밀번호=401
PASS     B-LOGIN-LOCK-2 잠금은 그 계정만이다(다른 계정의 맞는 비밀번호는 200) | 다른 계정=200
PASS     B-LOGIN-LOCK-3 틀린 비밀번호를 동시에 보내 401 합계가 상한(10) 이상이 된 뒤 맞는 비밀번호는 거부됨(원자 예약) | 동시 응답=401,401,401,401,401,401,401,401,401,401 401 합계=10 이후 맞는 비밀번호=401
INFO     B-LOGIN-LOCK-3-OBS 동시 틀린 비밀번호 요청 중 503(경합) 건수(관측) | 503=0건(전체 동시 요청 중). 503은 실패로 세지 않으므로 상한 도달이 한 번 더 늦어진다. 제품이 의도한 경합 응답인지는 인증 API 검수 판단 대기
INFO     B-LOGIN-LOCK-4 900초 경과 뒤 로그인 재허용 | 시간을 앞당길 수 없어 이번 실행에서 확인하지 않음(경과 구간은 서버 LOGIN_LOCKOUT 설정을 줄여야 확인 가능)
PASS     B-X claude.ai 외부 접속 차단 확인(안전장치 확인 항목, 기능 시험이 아님. 응답 받은 요청 0이어야 함) | 이름 해석 차단 + route abort. 응답 받은 claude.ai 요청=0건, 시도한 경로=/api/mcp/auth_callback
{"PASS":56,"INFO":13,"NOT_RUN":2}
```
