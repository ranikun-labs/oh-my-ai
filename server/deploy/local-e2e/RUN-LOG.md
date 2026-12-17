# 브라우저 전체 실행 로그 요약 (RPL-547, 2026-12-17T13:00:24.510Z)
> 이 파일은 실행기가 RUN_DIR에 쓴 요약을 사람이 수동으로 옮겨 둔 것이다(5차, 하네스 bffb4eb + 안정화 수정 기준). 실행기는 이 파일을 덮어쓰지 않는다.
비밀값(토큰·코드·쿠키·동의토큰)은 넣지 않았다. URL의 code·nonce는 가렸다. 재동의 URL 설정: https://devai.ranikunlabs.com/reconsent

```
PASS     B-N1 가입 + 이메일 인증(하네스 우편함 진단 경로로 코드 조회) | signup=201 verify=200
PASS     B-F1 중복 가입 거부 | status=409
PASS     B-N2 FE 로그인 화면 입력 + 동의 화면 허용 클릭 + 세 API(login, consent/token, consent/confirm) 200 | steps=login,consent api=POST api/api/v1/auth/dev-ai/session/login 200 | POST api/api/v1/auth/dev-ai/consent/token 200 | POST api/api/v1/auth/dev-ai/consent/confirm 200 | GET oauth/oauth/login/callback 303
  [원문 체인 (i)] GET oauth.devai.ranikunlabs.com/authorize?client_id=local-e2e-test-client&response_type=code&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback&scope=mcp%3Aread&resource=https%3A%2F%2Fmcp.devai.ranikunlabs.com%2Fmcp&code_challenge=MqkjFGG5RFZwtWLijuQw7y_L6apAiOfffeC-xSaGkMk&code_challenge_method=S256&state=first -> GET oauth.devai.ranikunlabs.com/interaction/HiX5gSORb57xpP8DQkHZYTieiLFPtoX-x17z4F9lcfb -> GET oauth.devai.ranikunlabs.com/oauth/login/callback?nonce=%3C%EA%B0%80%EB%A6%BC%3E -> GET oauth.devai.ranikunlabs.com/authorize/HiX5gSORb57xpP8DQkHZYTieiLFPtoX-x17z4F9lcfb -> GET oauth.devai.ranikunlabs.com/interaction/9errq5qyw3IYcvETF4pJ9yVwaicHf7lvUcIEWyN4V-W -> GET oauth.devai.ranikunlabs.com/authorize/9errq5qyw3IYcvETF4pJ9yVwaicHf7lvUcIEWyN4V-W -> GET claude.ai/api/mcp/auth_callback?error=access_denied&error_description=%EB%8F%99%EC%9D%98%EB%A5%BC+%EB%8B%A4%EC%8B%9C+%EB%B0%9B%EC%95%84%EC%95%BC+%ED%95%9C%EB%8B%A4&state=first&iss=https%3A%2F%2Foauth.devai.ranikunlabs.com
INFO     B-N5b-1i 첫 흐름 (i) 재동의 URL 설정 구성: 재동의 303 미발생, access_denied+state 관측(어느 계약 분기를 탔는지는 계약 판단 대기) | terminal=https://claude.ai/api/mcp/auth_callback?error=access_denied&error_description=%EB%8F%99%EC%9D%98%EB%A5%BC+%EB%8B%A4%EC%8B%9C+%EB%B0%9B%EC%95%84%EC%95%BC+%ED%95%9C%EB%8B%A4&state=first&iss=https%3A%2F%2Foauth.devai.ranikunlabs.com error=access_denied desc=동의를 다시 받아야 한다 state=first oauth=303>302>303>303>303>303
  [원문 체인 (ii)] GET oauth.devai.ranikunlabs.com/interaction/9errq5qyw3IYcvETF4pJ9yVwaicHf7lvUcIEWyN4V-W
INFO     B-N5b-1ii 첫 흐름 (ii) 이미 종료된 uid 재접근(INFO: 403은 계약 RC-2(c) 해당 판단, 독립 검수 대기) | terminal=- error=- state=- oauth=403
PASS     B-N5b-2 같은 브라우저 새 /authorize 1회 → 코드(계약 해석 근거, 검수 판정 대기) | failed=FAILED claude.ai/api/mcp/auth_callback net::ERR_NAME_NOT_RESOLVED final=blank steps=(화면 조작 없음) error=- desc=- oauth=303>303>303
PASS     B-N6 /token 코드 교환(PKCE, resource) | status=200 err=- scope=mcp:read expires_in=1800
PASS     B-N7a MCP tools/list(토큰 사용) | status=200 tools=model_policy,tech_hive_check_draft,knowledge_resolve,harness_route,harness_procedure,harness_check wwwAuth=- body={"result":{"tools":[{"name":"model_policy","description":"승인된 모델 정책으로 역할·위험도에 맞는 기본 모델을 고르거나(default), 요청한 모델 조합이 허용되는지 
PASS     B-N7b MCP tools/call 1건(스키마 기반 인자, isError!==true) | tool=harness_route args=request status=200
PASS     B-F6 잘못된 토큰 MCP 거부 | status=401
PASS     B-N8 OAuth refresh(회전) | status=200 err=- desc=-
PASS     B-F2a 회전된 이전 refresh 재사용 거부 | status=400 err=invalid_grant
PASS     B-F2b 재사용 탐지 뒤 새 refresh도 거부(Family 폐기) | status=400 err=invalid_grant
PASS     B-F2c Family 폐기 뒤 해당 access token의 MCP 호출(관측) | status=401
PASS     B-N8b Identity refresh(브라우저 쿠키) | status=200
PASS     B-N9a 로그아웃 200 | status=200
PASS     B-N9b 로그아웃 뒤 Identity refresh 거부 | status=401
PASS     B-N9c 로그아웃 뒤에도 MCP 유지(계약 T58·DEC-159: 세션 분리) | before=200 after=200
PASS     B-N9d 로그아웃 뒤에도 OAuth refresh 유지(계약 T58·DEC-159) | status=200 err=-
PASS     B-F3a 동시 refresh 2건(같은 refresh token): 성공 최대 1건 | status=200,400 성공=1
INFO     B-F3b 경쟁 뒤 살아남은 refresh 상태(관측) | status=400 err=invalid_grant
FAIL     B-D1 연결 해제 뒤 MCP·refresh 거부 | 해제 전 MCP=200 start=303 handoff=200 consume=200/incomplete 해제 뒤 MCP=200 refresh=200
FAIL     B-D2 회수 경쟁(해제 consume과 OAuth refresh 동시) | 해제 전 MCP=200 start=303 handoff=200 consume=200/incomplete 해제 뒤 MCP=200 refresh=- 동시refresh=200 동시refresh로 받은 토큰: MCP=200 refresh=200 [경쟁 판정 불가(D-14): consume이 incomplete로 끝나 회수 효력이 없다]
PASS     B-F4 만료 access token 거부(저장 만료 필드를 직접 과거로 수정한 대체 절차) | before=200 수정 항목=1 after=401
PASS     B-F5 인증 코드 재사용 거부 | status=400 err=invalid_grant
PASS     B-F5b 코드 재사용 탐지 뒤 먼저 발급된 토큰 회수(관측) | 재사용 전=200 후=401
PASS     B-F7 resource 불일치 /token 거부 | status=400 err=invalid_target
PASS     B-X claude.ai 외부 접속 차단 확인(안전장치 확인 항목, 기능 시험이 아님. 응답 받은 요청 0이어야 함) | 이름 해석 차단 + route abort. 응답 받은 claude.ai 요청=0건, 시도한 경로=/api/mcp/auth_callback
{"PASS":23,"INFO":3,"FAIL":2}
```
