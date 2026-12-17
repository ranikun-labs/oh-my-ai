# V0.1 내부 Alpha E2E 점검 절차 (RPL-448 Lane G)

> Private Beta 기준(운영자 승인·초대). Open Beta는 `server/deploy/open-beta-e2e.md`를 본다.

이 문서는 실제 DEV 환경에서 사람이 따라 하며 단계별 통과 여부를 기록하는 절차다.
자동화 범위는 `alpha-smoke.mjs`의 읽기 전용 확인뿐이다. 나머지 단계는 사람이 브라우저·메일·Claude 앱에서 수행한다.

- 목적: 홈페이지 신청부터 연결 해제까지 V0.1 흐름이 DEV에서 끝까지 도는지 확인한다.
- 이 문서는 기능을 켜지 않는다. 플래그 `OAUTH_MCP_AUTH`는 점검 대상 환경이 이미 설정된 상태를 확인만 한다.
- 주소·계정·비밀값은 이 문서에 적지 않는다. 기록은 `<MCP_URL>`, `<AUTH_URL>` 같은 자리표시자로 남기고, 실제 값은 운영 기록에만 둔다.
- 실행 전 전제: 대상 저장소 CD가 DEV에 배포를 마쳤고, 점검자는 테스트 계정 하나를 준비했다.

## 표기

- PASS: 기대 결과와 일치한다.
- FAIL: 기대 결과와 다르다. 아래 "실패 시 확인할 로그"를 보고 멈춘다.
- NOT_RUN: 이번 점검에서 실행하지 않았다. 이유를 함께 적는다.
- BLOCKED: 앞 단계가 FAIL이라 진행할 수 없다.

## 1. 자동 읽기 전용 점검 (먼저 실행)

E2E 전 자동 점검은 플래그를 켠 상태를 기대하고 돌린다(`ALPHA_EXPECT_FLAG=on`). E2E 5~9단계가 플래그 ON을 전제하기 때문이다.

- ON 실행(E2E 시작 조건): 아래 명령을 `ALPHA_EXPECT_FLAG=on`으로 실행하고 전부 PASS여야 한다. FAIL이면 E2E를 시작하지 않는다.

```bash
ALPHA_MCP_URL=<MCP_URL> ALPHA_OAUTH_URL=<AUTH_URL> ALPHA_EXPECT_FLAG=on node server/deploy/alpha-smoke.mjs
```

- OFF 실행(기준선): 기능을 켜기 전이나 되돌린 뒤의 상태를 확인할 때만 `ALPHA_EXPECT_FLAG=off`로 실행한다. OFF 실행 결과는 E2E 통과 근거가 아니다.

```bash
ALPHA_MCP_URL=<MCP_URL> ALPHA_OAUTH_URL=<AUTH_URL> ALPHA_EXPECT_FLAG=off node server/deploy/alpha-smoke.mjs
```

| 단계 | 기대 결과 |
|---|---|
| non_mcp_path_404 (/, /revoke, /mcp/, /mcpx) | 전부 404 |
| mcp_no_auth_401 | 인증 없이 POST /mcp는 401 |
| mcp_www_authenticate_bearer | WWW-Authenticate가 Bearer로 시작 |
| flag_state_matches_expectation | ON이면 401 WWW-Authenticate에 resource_metadata가 있음, OFF면 없음(기대값과 다르면 FAIL) |
| oauth_prm | PRM의 resource가 MCP 주소와 정확히 같고 authorization_servers가 있음 |
| oauth_as_metadata | code_challenge_methods_supported에 S256 |

- 종료 코드 0은 모든 실행 단계가 PASS 또는 NOT_RUN이라는 뜻이다.
- NOT_RUN은 `ALPHA_OAUTH_URL`을 주지 않았을 때만 나온다.
- 이 점검은 토큰을 쓰지 않는다.

## 2. 사람이 수행하는 E2E 흐름

각 단계마다 PASS/FAIL과 시각, 사용한 테스트 계정 식별자(이메일 전체는 적지 않는다)를 기록한다.

| # | 단계 | 수행 | 기대 결과 | 실패 시 확인 |
|---|---|---|---|---|
| 1 | 홈페이지 | 공개 홈페이지 접속, 신청 진입점 확인 | 신청 버튼이 보이고 오류 페이지 없음 | 홈페이지 배포 로그, 브라우저 콘솔 |
| 2 | 신청 | 신청 폼 제출 | 접수 완료 화면, 중복 신청 시 같은 응답 | 신청 API 응답 코드, 입력 검증 로그 |
| 3 | 초대 메일 | 테스트 메일함에서 초대 메일 수신 확인 | 메일 도착, 링크 1개, 만료 안내 포함 | 메일 발송 로그, 스팸함 |
| 4 | 가입·로그인 | 초대 링크로 가입 후 로그인 | 로그인 성공, 계정 상태 활성 | 계정 상태 테이블 기록, 로그인 응답 |
| 5 | OAuth 인가 | Claude에서 MCP 연결 시작 → 로그인 → 동의 | 동의 화면 표시, 승인 후 Claude로 복귀 | /authorize·/token 응답, PKCE 검사 실패 여부 |
| 6 | Claude MCP 연결 | Claude 앱의 커넥터 목록에서 연결 완료 표시 | 도구 목록이 보임 | 401 WWW-Authenticate의 resource_metadata, /mcp 응답 |
| 7 | knowledge_resolve 호출 | Claude에서 도구 호출 1회 | 결과가 돌아오고 오류 없음 | MCP 요청 로그(토큰 원문 없음), 도구 오류 코드 |
| 8 | 토큰 갱신 | 액세스 토큰 만료 후(또는 갱신 유도) 재호출 | 새 토큰으로 호출 성공, 이전 RT는 재사용 불가 | /token grant_type=refresh_token 응답, invalid_grant 여부 |
| 9a | 연결 해제: Grant 전체 폐기 | Claude에서 커넥터 제거(grant 전체를 없애는 경로인지 먼저 확인) | 이후 그 grant의 AT·RT 모두 거부 | 커넥터 제거가 호출하는 경로, 이후 /token·/mcp 응답 |
| 9b | 연결 해제: RT 1개만 /revoke | RT 1개를 OAuth /revoke에 보낸다(커넥터 제거와 별개의 점검) | refresh는 invalid_grant, 같은 grant의 AT는 만료 전까지 통과하고 만료 뒤 401 | /revoke 응답(200, RFC 7009), /token invalid_grant, AT 만료 뒤 /mcp 401 |

## 3. 단계별 세부 기준

- 단계 5: 동의 없이 인가 코드가 발급되지 않아야 한다. 실패 시 Grant·Consent 기록을 먼저 확인한다.
- 단계 6: 플래그 ON 상태에서 401 WWW-Authenticate에 `resource_metadata`가 있어야 한다. 플래그 OFF 상태이면 `resource_metadata`가 없다. 이때 5~9단계는 진행하지 않고 BLOCKED로 기록한다(OFF는 이 E2E의 대상이 아니다).
- 단계 7: 호출 로그에 토큰 원문·authorization code가 없어야 한다. 있으면 즉시 FAIL로 기록하고 중단한다.
- 단계 8: 갱신 후 이전 리프레시 토큰으로 다시 요청하면 거부되어야 한다(회전, grace 없음).
- 단계 9a: 커넥터 제거가 grant 전체를 폐기하는 경로인지 확인되지 않으면 9a는 NOT_RUN으로 적고 이유를 남긴다. 추정으로 PASS 처리하지 않는다.
- 단계 9b: RT 1개 폐기는 grant 전체를 지우지 않는다(#462 수정, #100 §10.2). 같은 grant의 AT가 만료 전에 거부되면 FAIL이다.
- 단계 9: /revoke는 OAuth 서비스 주소에만 있다. MCP 주소의 /revoke는 404여야 한다(자동 점검 1번 항목).

## 4. 실패 시 확인할 로그 (위치만 적는다)

- 홈페이지·신청: 웹 배포 로그, 신청 API 액세스 로그.
- 메일: 메일 발송 서비스의 전송 기록.
- OAuth 서비스: 요청 경로·상태 코드 로그(토큰 값은 마스킹되어 있어야 한다).
- MCP Lambda: 함수 로그에서 요청 경로·상태 코드·요청 ID만 본다. 본문과 헤더 값은 보지 않는다.
- 계정 상태·동의 저장소: 해당 테이블의 항목 존재 여부만 확인한다(값은 기록하지 않는다).

## 5. 중단 기준

- 단계 중 하나가 FAIL이면 그 뒤 단계는 BLOCKED로 기록하고 멈춘다.
- 토큰 원문·비밀값이 로그나 화면에 보이면 즉시 중단하고 운영 세션에 알린다.
- 기능 플래그를 켜거나 끄는 작업은 이 절차에 없다. 필요하면 별도 승인을 받는다.

## 6. 보고 형식

- 자동 점검: 단계명과 PASS/FAIL/NOT_RUN 목록.
- 사람 점검: 단계 1~8, 9a, 9b의 PASS/FAIL/NOT_RUN/BLOCKED와 실패 단계의 로그 위치.
- NOT_RUN 항목은 이유를 같이 적는다.
- 이 점검은 CI가 아니다. 결과는 운영 기록에 남기고 PR에는 절차와 자동 점검 결과만 남긴다.
