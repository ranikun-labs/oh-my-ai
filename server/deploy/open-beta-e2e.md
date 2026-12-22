# Dev AI V0.1 Open Beta 실제 DEV 연결 시험 (RPL-547)

실제 DEV에서 **가입 → 이메일 인증 → 승인 → Claude 연결 → 도구 호출 → 연결 해제**가 끝까지 되는지 확인하는 절차다.

- 상태: **아직 한 번도 실행하지 않았다.** 모든 단계는 실행 안 함(NOT_RUN)이다.
- 이 문서와 실행기는 배포하지 않고, 기능을 켜지 않는다.
- 초대 방식 Private Beta 절차는 `server/deploy/alpha-e2e.md`를 본다.

## 먼저 볼 것: 따라 하기 체크리스트

시작 전 (하나라도 아니면 멈춘다)

- [ ] 배포된 MCP·OAuth 서버의 커밋이 시험할 커밋과 같다 → [1절](#1-시험-전-확인-배포된-버전이-시험-대상-커밋인가)
- [ ] Identity·OAuth 두 곳의 연결 해제 스위치가 DEV에서 모두 켜져 있다 → [2절](#2-켜져-있어야-하는-것)
- [ ] 시험 전용 계정과 전용 수신함이 있다 (개인 이메일 금지)
- [ ] 설정·입력 파일을 저장소 밖에 만들었다 → [5절](#5-실행기-사용법)

실행

| # | 누르는 것 | 보여야 하는 것 | 단계 |
|---|---|---|---|
| 1 | 실행기를 `--execute`로 시작 | 가입·인증 전 거부를 자동 확인하고, 실행기가 인증 메일을 요청한 뒤 인증 코드를 묻는다 | V0~S3 앞 |
| 2 | 메일의 인증 코드를 입력하고, 이어지는 질문에 `yes`를 입력 | 코드 확인 뒤 "승인 전 로그인"이 권한 없음으로 거부된다 | S3, S3b |
| 3 | Claude에서 Dev AI 커넥터 연결 → 시험 계정으로 로그인 | **"아직 이용 승인 전이에요"**. Claude는 연결되지 않는다 | S3c |
| 4 | 운영자가 이용 권한 부여 → 실행기에 `granted` 입력 | 실행기가 로그인·갱신·로그아웃을 끝까지 확인한다. 결과를 파일로 저장한다 | S3d~S9 |
| 4a | 웹에 로그인한 뒤 브라우저 개발자 도구에서 저장소(localStorage·sessionStorage)를 본다 | access 토큰 값이 없다. 본 결과는 9번 `--merge` 때 `accessNotInBrowserStorage`로 적는다 | S4 브라우저 점검 |
| 5 | Claude에서 다시 연결 → 로그인 → 동의 화면에서 허용 | Claude로 돌아와 **연결됨**, 도구 목록이 보인다 | S5 |
| 6 | Claude 대화에서 Dev AI 도구를 한 번 사용 | **대화에 도구 결과가 나온다** | S6 |
| 7 | 바로 이어서 웹 `/connect`의 "연결 해제 시작" → 로그인 | **"완료"**가 보인다 ("미완료"면 해제된 것이 아니다) | S10 |
| 8 | 1분 안에 Claude에서 같은 도구를 다시 사용 | **실패하고 다시 연결하라고 한다.** 결과가 나오면 불합격 | S10 |
| 9 | 본 것을 입력 파일에 적고 `--merge` 실행 | 단계별 합격·불합격·실행 안 함 표 | 5절 |

- 실행기(`--execute`) 중에는 사람 단계(S3c·S5·S6·S10 등)와 S4 브라우저 점검이 PASS가 되지 않는다. HTTP 확인만으로는 S4가 끝나지 않는다. 4번·4a번까지 끝난 뒤 본 것을 입력 파일에 적고 9번에서 `--merge`로 합칠 때만 PASS가 될 수 있다.

바로 멈출 때: 화면·로그에 토큰이나 인증 코드가 보임, 승인 전인데 연결됨, 해제 뒤에도 도구가 됨.

## 0. 판정 규칙

- **합격(PASS)**: 실제 DEV에서 실행해 기대한 결과를 직접 봤다.
- **불합격(FAIL)**: 결과가 기대와 다르다. 뒤 단계는 멈춘다.
- **실행 안 함(NOT_RUN)**: 실행하지 않았거나 전제가 없다. 이유를 적는다. 합격 건수에 넣지 않는다.

합격이 아닌 것: 코드만 읽고 한 추론, 로컬·모의 서버 결과, 시험 0건, 자동 점검(S0)만 통과한 것, **서버의 200·401 응답만 본 것**. 연결은 앱에 "연결됨"과 도구 목록이 보여야 하고, 호출은 대화에 결과가 나와야 합격이다.

결과는 세 가지로 나눠 적는다. 앞의 것이 됐다고 뒤의 것이 된 것이 아니다.

| 구분 | 뜻 | 실행기 출력 |
|---|---|---|
| 배포됨 | 시험할 커밋이 DEV에 올라가 있다 | `stages.deployed` |
| 활성화됨 | 기능이 켜져 있다 (MCP 로그인, 연결 해제, ChatGPT) | `stages.activated` |
| 시험 통과 | 필수 단계가 실제로 모두 합격했다 | `stages.tested`, `verdict` |

증거로 남기는 것은 시각, 상태 코드, 오류 코드, 본 화면 이름뿐이다. 토큰·쿠키·인증 코드·비밀번호·이메일·계정 번호는 어디에도 적지 않는다.

## 1. 시험 전 확인: 배포된 버전이 시험 대상 커밋인가

**MCP·OAuth 서버는 dev에 병합해도 자동으로 배포되지 않는다.** 병합된 코드와 DEV에서 도는 코드가 다를 수 있다.

1. 시험할 커밋의 40자리 SHA를 정해 설정 파일 `targetCommits`에 적는다.
2. 두 함수의 설명(Description)을 읽는다. 배포 스크립트가 `src=<40자리 SHA>`를 적어 둔다.
3. 읽은 값을 입력 파일 `deployedCommits`에 적는다. 시험할 커밋을 그대로 베껴 넣지 않는다.
4. 다르면 실행기가 불합격으로 멈추고 서버를 호출하지 않는다. 읽지 못했으면 실행 안 함으로 멈춘다.

배포 명령과 승인 경계는 여기서 다시 쓰지 않는다. 기존 문서를 따른다.

- MCP 서버: `server/deploy/README.md`의 "MCP OAuth 설정 배포"
- OAuth 서버: `server/deploy/OAUTH-LAMBDA.md` 5절(설정 이름)·6절(실행과 Owner 승인 전 확인)

웹 화면과 Identity 서버도 시험 대상 버전인지 각 저장소의 배포 기록으로 확인한다. 설정 `targetCommits`에 이름을 더 적으면 실행기가 함께 대조한다.

## 2. 켜져 있어야 하는 것

| 무엇 | 없으면 | 확인 방법 |
|---|---|---|
| MCP 로그인 `OAUTH_MCP_AUTH=on` | 전체 중단 | 실행기 S0 |
| 공개 가입·이메일 발송 (Identity) | S1·S3 진행 불가 | 가입 화면에서 제출이 된다 |
| 운영자 권한 부여 명령 (Identity) | S3d 이후 진행 불가 | platform-services 운영자 Runbook |
| 연결 해제: `OAUTH_DISCONNECT_ENABLED=true`, `OAUTH_ORIGIN`, `OAUTH_DISCONNECT_RETURN_URL`, 웹의 해제 버튼 | S10 실행 안 함 | `/connect`의 버튼이 "연결 해제 시작"이다 |
| 연결 해제 (Identity): `PLATFORM_IDENTITY_DISCONNECT_ENABLED=true` | S10 실행 안 함 | 기본은 꺼짐이다. 웹 버튼만 보고는 알 수 없다. 근거: platform-services `docs/runbooks/dev-ai-auth-config.md` |
| ChatGPT 클라이언트: Identity 동의 목록에 먼저 등록, 그다음 `OAUTH_CHATGPT_CLIENT_ID`, ChatGPT 쪽 앱 등록 | S5c·S6c·S10b·S10c 실행 안 함 | `OAUTH-LAMBDA.md` 5절 "ChatGPT 연결 배포 순서" |
| 운영자 권한 회수 명령 (RPL-611) | S11 실행 안 함 | platform-services 운영자 Runbook |

- **공개 가입은 허용한다.** 가입이 열려 있는 것은 불합격이 아니다. 지켜야 할 것은 "가입·인증·로그인만으로는 MCP 권한이 생기지 않는다"이다.
- 주의: `oauth-lambda-deploy.sh`는 함수 환경변수를 통째로 다시 쓰고, 현재 `OAUTH_DISCONNECT_ENABLED`는 넣지 않는다. OAuth 서버를 다시 배포했으면 연결 해제가 꺼졌는지 다시 확인한다. 켜는 것은 Owner 승인 대상이다.

## 3. 필수 단계

### 가입과 승인

| 단계 | 하는 일 | 합격 | 불합격 |
|---|---|---|---|
| V0 | 배포된 SHA 대조 | MCP·OAuth 모두 같다 | 하나라도 다르다 |
| S0 | `alpha-smoke.mjs`를 켜짐 기대값으로 실행 | 전부 통과 | 하나라도 실패. S1을 시작하지 않는다 |
| S1 | 가입 요청 | 접수됨. 토큰·쿠키 없음 | 5xx, 가입만으로 세션 발급 |
| S2 | 인증 전 로그인 | 거부, 토큰 없음 | 토큰 발급, 5xx |
| S3 | 인증 메일을 요청한 뒤, 실제 메일의 코드로 인증 | 요청이 202로 접수되고 메일이 온다. 요청·인증 모두 토큰 없음 | 메일 없음, 요청 응답에 세션이나 코드 필드, 코드가 화면·응답에 노출 |
| S3a | 틀린·이미 쓴·만료된·다른 계정의 코드 제출 | 모두 거부, 계정 상태 그대로 | 하나라도 인증됨 |
| **S3b** | **인증 뒤, 승인 전 로그인** | **"권한 없음" 오류로 거부, 토큰 없음** | **토큰 발급**, 또는 다른 오류 |
| **S3c** | **승인 전 Claude 연결 시도** | **승인 대기 화면에서 멈추고 앱은 연결되지 않음** | **연결되거나 도구 목록이 보임** |
| S3d | 운영자가 권한 부여 | 부여 명령 성공. 실제 효과는 S4로 확인 | 부여 실패 |
| S4 | 승인 뒤 로그인 | 성공. refresh 쿠키가 `HttpOnly`·`Secure`·`SameSite`. access는 브라우저 저장소에 없음(직접 확인) | 속성 누락, access가 저장소에 남음 |

S2의 거부 사유는 계정 존재를 드러내지 않으려고 "미인증"이라고 따로 알려 주지 않을 수 있다. 거부됐고 토큰이 없으면 합격이다.

**인증 메일은 가입으로 나가지 않는다.** 가입 API(S1)는 메일을 보내지 않는다. 인증 메일은 인증 메일 요청(`verifyRequest`, 설정 `requests.verifyRequest`)에서만 나간다. 실행기는 S2 뒤, S3의 코드 입력 전에 이 요청을 보낸다. 웹 `/beta/verify-email`이 가입 뒤 이 요청을 자동으로 보내는 수정은 별도 작업 중이므로, 이 시험은 웹 화면의 요청에 기대지 않는다.

### Claude 연결과 웹 세션

| 단계 | 하는 일 | 합격 | 불합격 |
|---|---|---|---|
| S5 | Claude에서 연결 → 로그인 → 동의 | 앱에 연결됨 + 도구 목록 | 동의 없이 연결, 연결 표시 없음 |
| S6 | 도구 1회 사용 | 대화에 결과가 나온다 | 호출 실패, 로그에 토큰 노출 |
| S5a | 변조한 access로 `/mcp` 호출 | 401 | 도구 응답 |
| S5b | access 만료(30분) 뒤 앱 재시작 후 호출 | 다시 로그인하지 않고 된다 | 유효한 연결인데 재로그인 요구 |
| S7-W / S7-M | 웹 / MCP refresh 1회 | 새 토큰 발급, 옛 토큰 교체 | 교체되지 않음 |
| S8-W / S8-M | 이미 쓴 refresh 재사용 뒤 새 refresh 사용 | 둘 다 거부 | 하나라도 성공 |
| S8a-W / S8a-M | 같은 refresh로 동시에 2번 요청 | 성공 1건 이하, 이후 이긴 쪽의 새 refresh도 거부. 503이면 폐기되지 않아야 한다 | 성공 2건, 이후 갱신 성공 |
| S8b | 웹 refresh를 MCP에, MCP refresh를 웹에 제출 | 둘 다 거부 | 하나라도 성공 |
| S9a | Origin이 다르거나 없는 refresh·로그아웃 | 4건 모두 거부 | 하나라도 통과 |
| S9 | 로그아웃 뒤 refresh | 거부 | 갱신 성공 |
| S12 | Carelog·Finance 로그아웃 뒤 옛 access 호출 | 두 서비스 모두 거부 | 하나라도 성공 |

- "거부"는 400·401·403만 인정한다. 429·404·5xx는 거부를 증명하지 않는다.
- S5a·S7-M·S8-M·S8a-M·S8b·S10a는 MCP 토큰 원문이 있어야 한다. **Claude 앱에서는 토큰을 볼 수 없어 이 절차만으로는 실행할 수 없다.** 실행하지 못하면 실행 안 함으로 남기고, 로컬 시험(`server/test/oauth-*.test.mjs`) 통과를 대신 적지 않는다.

### S10. Dev AI에서 Claude 연결 해제

기대값: 화면에 **"완료"가 뜬 뒤의 첫 요청부터** access와 refresh가 모두 거부된다. 허용 지연은 없다.

근거: MCP 서버는 요청마다 저장된 연결 기록을 캐시 없이 강한 일관성으로 다시 읽는다(`server/oauth/verify-access.mjs`의 grant 확인, `server/oauth/dynamo-adapter.mjs`의 `createDynamoReadStore`). 해제는 그 기록에 폐기 표시를 쓰고 다시 읽어 확인한 뒤에만 "완료"를 낸다(`server/oauth/disconnect.mjs`).

1. Claude에서 도구가 되는 것을 확인한다. **마지막 연결·갱신 뒤 30분 안에 한다.** 넘으면 단순 만료와 구분되지 않는다.
2. 웹 `/connect` → "연결 해제 시작" → 로그인 → "완료"를 확인한다.
3. 1분 안에 Claude에서 도구를 다시 쓴다. 실패하고 다시 연결을 요구해야 한다.
4. 서버 기록 확인 (두 항목을 따로 본다)
   - `serverMcpRefusalRecorded`: 배포된 MCP 함수의 표준 출력 로그(CloudWatch Logs, 로그 그룹 이름은 배포 설정에서 확인)에서 `event: "mcp_access_refused"`이고 `reason`이 `revoked` 또는 `grant_revoked`인 줄을 찾는다.
     - 줄에는 시험 연결을 가리키는 값이 없다. 상관값은 grant의 sha256(`grantIdHash`)뿐이고, 운영자가 시험 연결의 grant id를 알 수 없어 이 줄을 시험 연결과 직접 대조할 수 없다.
     - 그래서 인정 조건은 이것이다. **"완료" 시각 전후 범위(완료 1분 전부터 완료 1분 뒤까지)에 같은 사유의 다른 폐기 거부 줄이 없을 때만** 이 줄을 시험 연결의 거부로 인정한다. 다른 줄이 있으면 인정하지 않고 S10을 NOT_RUN으로 둔다.
     - `at`은 초 단위 epoch다. 폐기 표식은 화면의 "완료"보다 먼저 써질 수 있어, 기록 시각이 "완료"보다 앞설 수 있다. 그래서 범위를 완료 1분 전부터 잡는다.
     - 같은 1분 창에서는 같은 연결의 두 번째 거부가 줄로 남지 않는다. 그래서 다음 줄이 없어도 거부되지 않은 것이 아니다.
     - 줄이 없다고 거부되지 않은 것은 아니다. 기록이 빠지는 이유는 다음과 같다: (1) 인스턴스 하나당 (사유, grantIdHash) 항목 상한은 창마다 1000개다. 상한에 처음 닿은 창에는 식별자 없는 `mcp_access_refused_sampled` 줄이 한 번 남는다. (2) 기록 쓰기가 실패하면 그 창에서는 다시 쓰지 않는다(삼키고 다음 창을 기다린다). (3) `grant_missing`(연결 기록이 TTL로 지워진 뒤 요청)은 기록하지 않는다. (4) 창과 상한은 인스턴스마다 따로 센다.
     - 판정: 위 인정 조건을 만족하는 줄을 찾았을 때만 `serverMcpRefusalRecorded`를 채운다. 찾지 못하면 "기록 확인 못함"으로 남기고, 앱에서 본 거부(`accessDenied`)만으로 S10을 합격시키지 않는다.
     - 해제가 끝까지 정리되면 access 기록 자체가 지워진다. 그 뒤 요청은 `unknown_token`으로 거부되고 이 줄은 남지 않는다. 줄은 폐기 표식은 있고 access 기록이 아직 남아 있을 때만 나온다. 그래서 정상 해제에서는 줄이 없는 것이 보통이다.
   - `serverRecordConfirmed`: `/token` 400 `invalid_grant`(refresh 거부)의 서버 기록. 배포된 **OAuth 함수**(MCP 함수가 아니다)의 표준 출력 로그에서 `event: "token_refresh_refused"`인 줄을 찾는다. `reason`에 따라 뜻이 다르다.
     - `grant_revoked`: 갱신하려던 연결에 폐기 표식이 있었다. 사용자가 해제했다는 증명은 아니다(재사용 감지·계정 차단도 같은 표식이다). 위 MCP 기록과 같은 인정 조건(완료 1분 전부터 1분 뒤까지 같은 사유의 다른 줄이 없음)을 만족할 때만 `serverRecordConfirmed`를 채운다.
     - `refresh_token_not_found`: 제시된 refresh의 기록이 저장소에 없었다. `grantIdHash`는 항상 `null`이다. 모르는 토큰, 만료 뒤 지워진 토큰, 해제로 지워진 토큰을 구분하지 않는다. **이 줄만으로는 `serverRecordConfirmed`를 채우지 않는다.** 시각과 함께 메모에만 적는다.
     - 해제는 아직 쓰지 않은 refresh 기록을 지운다. 그래서 정상 해제 뒤 앱의 갱신은 보통 `refresh_token_not_found`로 남는다. `grant_revoked`는 이미 쓴 refresh를 다시 냈거나 기록 정리가 덜 끝났을 때 나온다.
     - 줄이 없다고 거부되지 않은 것은 아니다. 앱이 갱신을 시도하지 않았을 수 있고, 1분 창·상한·쓰기 실패는 MCP 기록과 같다(상한 표시는 `token_refresh_refused_sampled`). 특히 `refresh_token_not_found`는 인스턴스마다 1분에 한 줄뿐이다.
   - 두 항목을 인정 조건대로 채우지 못하면 S10은 **실행 안 함(NOT_RUN)**이다. 정상 해제에서는 채우지 못하는 것이 보통이다(6절의 남은 막힘).

- 503은 거부로 세지 않는다. 저장소 장애일 수 있다.
- "미완료"가 뜨면 해제가 확정되지 않은 것이다. 합격이 아니며 "다시 시도"로 끝낸다.
- 해제 전에 이미 검사를 지난 요청 하나는 끝까지 처리될 수 있다. "완료" 뒤에 새로 보낸 요청으로 판정한다.
- **Claude 설정에서 커넥터만 지우는 것은 이 단계가 아니다.** 그 동작이 서버의 연결 기록까지 폐기하는지는 확인되지 않았다. 앱 삭제만 하고 합격으로 적지 않는다.

### S10a. `/revoke`로 refresh 1개만 폐기

S10과 기대값이 다르다. 표준(RFC 7009)에 따라 제시한 refresh 하나만 폐기하고 연결 기록은 남긴다.

- 합격: `/revoke` 200, 그 refresh는 `invalid_grant`, 이미 발급된 access는 자기 만료(최대 30분)까지만 되고 그 뒤 401.
- 불합격: 폐기한 refresh로 갱신됨, 만료 뒤에도 access가 됨, MCP 주소의 `/revoke`가 404가 아님.

## 4. 선택 단계 (전제가 있을 때만)

전제가 없으면 실행 안 함으로 남긴다. 필수 범위(Claude) 판정은 막지 않지만, **ChatGPT나 권한 회수가 검증됐다고 말할 수 없다.** 실행해서 불합격이면 전체 판정도 보류다.

| 단계 | 전제 | 하는 일 | 합격 |
|---|---|---|---|
| S5c | ChatGPT 등록 | ChatGPT에서 연결 → 로그인 → 동의 | 앱에 연결됨 + 도구 목록 |
| S6c | S5c | ChatGPT에서 도구 1회 사용 | 대화에 결과가 나온다 |
| S10b | 둘 다 연결 | S10(Claude 해제) 직후 ChatGPT에서 도구 사용 | ChatGPT는 **계속 된다** |
| S10c | Claude 재연결 + ChatGPT 연결 | ChatGPT 연결 해제 뒤 양쪽에서 도구 사용 | ChatGPT는 S10과 같은 기준으로 거부, Claude는 **계속 된다** |
| S11 | 운영자 회수 명령이 DEV에 있음 | 도구가 되는 상태에서 권한 회수 → 도구·갱신·로그인 시도 | 회수 완료 뒤 첫 MCP 요청부터 거부, 갱신·로그인도 거부 |

- Claude와 ChatGPT는 서로 다른 OAuth 클라이언트다. 연결 기록도 따로 생긴다. S10b를 하려면 S10 **전에** ChatGPT를 연결해 둔다.
- S10c의 현재 막힘: 웹의 "연결 해제 시작"은 Claude 클라이언트만 대상으로 한다. 서버는 ChatGPT 해제를 받지만 누를 화면이 없다. 웹에 추가되기 전까지 실행 안 함이다.
- ChatGPT를 나누기 전에 연결한 기록은 Claude 클라이언트 이름으로 남아 있다. 시험 전에 해제하거나 새 시험 계정을 쓴다.
- S11은 MCP 요청마다 계정 상태도 다시 읽으므로(`server/oauth/account-policy.mjs`) 즉시 거부가 기대값이다. 확인 뒤 다시 부여해도 회수 전 토큰은 되살아나지 않아야 한다.

## 5. 실행기 사용법

실행기 `server/deploy/scripts/open-beta-e2e.mjs`는 웹 로그인 쪽(V0~S4, S7-W, S8-W, S9a, S9)을 자동으로 확인한다. Claude·ChatGPT 화면은 사람이 보고 적는다.

```
# 1) 계획만 보기 (기본). 네트워크를 쓰지 않는다. 종료 코드는 항상 1이다.
node server/deploy/scripts/open-beta-e2e.mjs --config <설정.json>

# 2) 실제 실행. 터미널에서 직접 실행한다(중간에 인증 코드와 granted를 묻는다).
node server/deploy/scripts/open-beta-e2e.mjs --config <설정.json> --execute --inputs <입력.json> > <결과.json>

# 3) 사람 단계를 적은 뒤 합치기. 네트워크를 쓰지 않는다.
node server/deploy/scripts/open-beta-e2e.mjs --merge <결과.json> --inputs <입력.json>
```

- 시험 계정은 실행할 때마다 새로 만든다. 계정이 이미 승인된 상태면 S2가 불합격(로그인 성공)으로 나온다. 인증만 끝나고 승인 전인 계정은 S2가 거부로 PASS지만, 새 인증 코드를 받을 수 없어 S3에서 막힌다. S2 증거는 "계정이 새것이라는 전제"에서만 뜻이 있다.
- 설정·입력·결과 파일은 저장소 밖에 두고 커밋하지 않는다. 비밀번호가 든 입력 파일은 본인만 읽게 만든다(`umask 077` 또는 `chmod 600`). 실행기는 그룹·기타 읽기 권한이 있으면 읽지 않고 멈춘다. 시험 뒤 지운다.

설정 파일. Identity 값은 platform-services `DevAiAuthController`·`DevAiRefreshCookie`와 대조해 채운다. 실행기에는 기본값이 없다.

```
{
  "identityOrigin": "<Identity Origin, https>",
  "feOrigin": "<웹 Origin>",
  "allowedHosts": ["<Identity 호스트>", "<웹 호스트>", "<MCP 호스트>", "<OAuth 호스트>"],
  "targetCommits": { "mcp": "<40자리 SHA>", "oauth": "<40자리 SHA>" },
  "accessTokenPath": "accessToken",
  "errorCodeField": "error",
  "notGrantedErrorCode": "DEV_AI_NOT_GRANTED",
  "refreshCookieName": "<refresh 쿠키 이름>",
  "requests": {
    "signup":  { "method": "POST", "path": "<가입 경로>", "okStatus": [201], "body": { "loginId": "${loginId}", "email": "${email}", "password": "${password}" } },
    "verifyRequest": { "method": "POST", "path": "<인증 메일 요청 경로>", "okStatus": [202], "body": { "loginId": "${loginId}" } },
    "verify":  { "method": "POST", "path": "<인증 확인 경로>", "okStatus": [200], "body": { "loginId": "${loginId}", "code": "${code}" } },
    "login":   { "method": "POST", "path": "<로그인 경로>", "okStatus": [200], "body": { "loginId": "${loginId}", "password": "${password}" } },
    "refresh": { "method": "POST", "path": "<갱신 경로>", "okStatus": [200], "body": {} },
    "logout":  { "method": "POST", "path": "<로그아웃 경로>", "okStatus": [200], "body": {} }
  },
  "alpha": { "mcpUrl": "<MCP 주소>", "oauthUrl": "<OAuth 주소>", "expectFlag": "on" }
}
```

입력 파일. `loginId`·`email`·`password`는 환경변수 `OBE_LOGIN_ID`·`OBE_EMAIL`·`OBE_PASSWORD`로 줘도 된다. 입력 파일은 두 종류다. 실행할 때와 합칠 때 쓰는 내용이 다르다.

실행용 입력(`--execute --inputs`). `manual`은 넣지 않는다. 사람 단계는 실행 중에 PASS가 되지 않는다.

```
{
  "loginId": "...", "email": "...", "password": "...",
  "deployedCommits": { "mcp": "<함수 설명에서 읽은 SHA>", "oauth": "<함수 설명에서 읽은 SHA>" },
  "prerequisites": { "disconnectEnabled": false, "chatgptClientRegistered": false, "operatorRevokeCli": false }
}
```

합치기용 입력(`--merge <결과.json> --inputs`). 실행 뒤 Claude 앱 등에서 직접 본 것만 바꾼다. 안 본 것은 `NOT_RUN`과 `false`로 그대로 둔다.

```
{
  "loginId": "...", "email": "...", "password": "...",
  "prerequisites": { "disconnectEnabled": false, "chatgptClientRegistered": false, "operatorRevokeCli": false },
  "manual": {
    "S4": { "status": "NOT_RUN", "note": "", "observed": { "accessNotInBrowserStorage": false } },
    "S3c": { "status": "NOT_RUN", "note": "", "observed": { "approvalPendingShown": false, "appNotConnected": false } },
    "S5": { "status": "NOT_RUN", "note": "", "observed": { "appConnected": false, "toolsListed": false } },
    "S6": { "status": "NOT_RUN", "note": "", "observed": { "toolResultSeen": false } },
    "S10": { "status": "NOT_RUN", "note": "", "observed": { "toolWorkedJustBefore": false, "completedShown": false, "accessDenied": false, "refreshDenied": false, "serverRecordConfirmed": false } }
  }
}
```

- 본 단계는 `status`를 `PASS`로, 본 항목은 `observed`를 `true`로 바꾼다. `disconnectEnabled`는 Identity와 OAuth 두 스위치를 모두 확인했을 때만 `true`다.
- 실제 메일 확인은 입력 파일이 아니라 실행 중 질문으로 받는다. 인증 코드를 입력하면 "실제 수신함의 메일로 받았습니까?"를 묻는다. `yes`만 서약으로 보고, 엔터(기본 아니오)면 코드를 제출하지 않고 S3은 실행 안 함이다.
- 단계마다 필요한 `observed` 이름은 계획 출력의 `observe`에 나온다. 하나라도 `true`가 아니면 실행 안 함으로 남는다. 관찰 항목이 정의되지 않은 사람 단계는 메모만으로 PASS가 되지 않는다.
- 합칠 때마다 입력 파일의 `manual` 전체를 다시 읽는다. 앞서 적은 단계를 지우지 않는다.
- 입력 파일은 본인만 읽게 만든다(`chmod 600`). 넓은 권한이면 실행기가 읽지 않고 멈춘다.

안전 규칙

- 토큰·쿠키·인증 코드·비밀번호·아이디·이메일은 출력하지 않는다. 메모에 이메일이나 긴 값이 있으면 메모 전체를 가린다.
- 사람이 적은 합격은 `PASS_manual`로 따로 센다. 실행기가 검증한 값이 아니다.
- 자동 단계를 사람 입력으로 합격시킬 수 없다. 모의 서버 결과는 항상 보류(HOLD)다.
- 요청은 설정한 Identity·웹·MCP·OAuth 주소로만 나간다. 대상 호스트는 설정의 `allowedHosts`에 적힌 것만 허용하고, 목록에 없으면 설정 검사에서 멈춘다.

## 6. 판정과 기록

- 필수 단계가 모두 합격이면 `verdict`가 `PASS`, 아니면 `HOLD`다. `PASS`도 출시 승인이 아니다. 출시는 Owner가 정한다.
- MCP 토큰 원문이 필요한 단계를 실행하지 못하면 결과는 `HOLD`로 남는다. 이 단계를 어떻게 실행할지, 또는 남은 위험으로 받아들일지는 Owner가 정한다.
- 운영 기록에 시험한 커밋, 실행 시각, `stages` 세 값, 단계별 결과, 실행 안 함의 이유를 적는다.
- 남은 막힘(현재): S10의 서버 기록. MCP 거부 기록과 `/token` 갱신 거부 기록은 있지만, 정상 해제는 토큰 기록을 지우므로 시험 연결의 거부라고 가리킬 수 있는 줄이 보통 남지 않는다. 인정 조건을 만족하는 줄을 찾지 못하면 S10과 `stages.activated.disconnect`는 `NOT_RUN`이다. 앱에서 본 거부와 `refresh_token_not_found` 줄을 합격 근거로 받아들일지는 Owner가 정한다.
- 이 시험은 CI가 아니다. PR에는 결과 요약만 남긴다.
