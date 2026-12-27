# Dev AI V0.1 Open Beta 실제 DEV 연결 시험 (RPL-547)

실제 DEV에서 **가입 → 이메일 인증 → 로그인 → Claude 연결 → 도구 호출 → 연결 해제**가 **운영자 승인 없이** 끝까지 되는지 확인하는 절차다. 이용 자격이 회수됐거나 정지된 계정이 거부되는지는 별도 계정으로 확인한다.

- 상태: **아직 한 번도 실행하지 않았다.** 모든 단계는 실행 안 함(NOT_RUN)이다.
- 이 문서와 실행기는 배포하지 않고, 기능을 켜지 않는다.
- 초대 방식 Private Beta 절차는 `server/deploy/alpha-e2e.md`를 본다.

## 먼저 볼 것: 따라 하기 체크리스트

시작 전 (하나라도 아니면 멈춘다)

- [ ] 배포된 MCP·OAuth·Identity 서버의 커밋이 시험할 커밋과 같다 → [1절](#1-시험-전-확인-배포된-버전이-시험-대상-커밋인가)
- [ ] **이메일 인증 때 이용 자격을 주는 버전의 Identity가 DEV에 배포돼 있다.** 그 전 버전에서는 이 시험이 의미가 없으므로 시작하지 않는다 → [1절](#1-시험-전-확인-배포된-버전이-시험-대상-커밋인가)
- [ ] **시험 동안만 가입을 열고 끝나면 닫는다.** `PLATFORM_IDENTITY_DEVAIAUTH_SIGNUPENABLED` 값이 없으면 앱은 가입을 연다(RPL-450). 시험 전에는 `true`, 끝나면 `false`를 배포 설정에 명시하고, 적용된 함수 설정에서 값을 확인한다
- [ ] Identity의 연결 해제 스위치가 DEV에서 켜져 있다 → [2절](#2-켜져-있어야-하는-것). OAuth 쪽은 가입 뒤 [S4a 준비](#s4a-시험-계정-등록과-목록-밖-계정의-해제-거부)에서 켠다
- [ ] 시험 전용 계정과 전용 수신함이 있다 (개인 이메일 금지)
- [ ] 위 계정과 **다른** 회수된 시험 계정이 있다. 없으면 S13은 실행 안 함, 전체 판정은 보류다 → [S13](#s13-이용-자격이-회수됐거나-정지된-계정의-거부)
- [ ] 연결 해제 허용 목록에 넣지 않을 **정상** 시험 계정이 하나 더 있다. 없으면 S4a는 실행 안 함, 전체 판정은 보류다
- [ ] 설정·입력 파일을 저장소 밖에 만들었다 → [5절](#5-실행기-사용법)

실행

| # | 누르는 것 | 보여야 하는 것 | 단계 |
|---|---|---|---|
| 1 | 실행기를 `--execute`로 시작 | 가입과 인증 전 로그인 거부를 자동 확인하고, 실행기가 인증 메일을 요청한 뒤 인증 코드를 묻는다 | V0~S3 앞 |
| 2 | 메일의 인증 코드를 입력하고, 이어지는 질문에 `yes`를 입력 | **바로 로그인된다.** 실행기가 갱신·로그아웃과 회수·정지 계정의 로그인 거부까지 확인하고 결과를 파일로 저장한다 | S3~S9, S13-L |
| 3 | 웹에 로그인한 뒤 브라우저 개발자 도구에서 저장소(localStorage·sessionStorage)를 본다 | access 토큰 값이 없다. 본 결과는 9번 `--merge` 때 `accessNotInBrowserStorage`로 적는다 | S4 브라우저 점검 |
| 3a | 운영자가 시험 계정 해시를 등록해 OAuth를 재배포하고 새 설정 버전 번호를 적는다 | 배포 로그에 `범위: 허용 계정 1개` | S4a 준비 |
| 3b | 목록 밖 정상 계정으로 연결 해제 시도 | **해제되지 않는다.** 로그에 `disconnect_account_not_allowed`, 쓰기 0건 | S4a |
| 4 | Claude에서 Dev AI 커넥터 연결 → 같은 시험 계정으로 로그인 → 동의 화면에서 허용 | Claude로 돌아와 **연결됨**, 도구 목록이 보인다 | S5 |
| 5 | Claude 대화에서 Dev AI 도구를 한 번 사용 | **대화에 도구 결과가 나온다** | S6 |
| 6 | 바로 이어서 웹 `/connect`의 "연결 해제 시작" → 로그인 | **"완료"**가 보인다 ("미완료"면 해제된 것이 아니다) | S10 |
| 7 | 1분 안에 Claude에서 같은 도구를 다시 사용 | **실패하고 다시 연결하라고 한다.** 결과가 나오면 불합격 | S10 |
| 8 | Claude에서 새로 연결 → **회수·정지된 별도 계정**으로 로그인 | **이용 자격이 없다는 안내.** Claude는 연결되지 않는다 | S13-C |
| 9 | 본 것과 설정 버전 번호를 입력 파일에 적고 `--merge` 실행 | 단계별 합격·불합격·실행 안 함 표 | 5절 |
| 10 | 토큰 단계까지 끝나면 OAuth 연결 해제 스위치를 끄고 신규 가입을 닫은 뒤 아래 "정리"의 계정 대조를 한다. 실패하거나 중단해도 한다 | 스위치가 꺼졌고, 적용된 함수 설정의 가입 값이 `false`이고, 모르는 계정이 남지 않았다 | 정리 |

**3a부터 9번의 토큰 단계까지는 OAuth를 다시 배포하지 않고 이어서 한다.** 중간에 다시 배포하면(설정만 바꿔도) 새 번호를 적고, 3b를 확인한 뒤 S5부터 다시 한다. 앞 번호의 결과와 합치지 않는다. S1~S4는 다시 하지 않아도 된다.

정리 (10번). 시험 중 열린 가입으로 다른 사람이 자격을 얻었을 수 있으므로 순서대로 한다.

1. 가입을 닫는다. `false`를 명시하고 적용된 함수 설정에서 확인한다. 값을 지우면 다시 열린다.
2. 인증 코드 수명(현재 900초, 실제 값은 `PLATFORM_IDENTITY_DEVAIAUTH_CODETTLSECONDS`에서 확인)이 지날 때까지 기다린다. 닫기 전에 가입한 사람이 그 안에 인증을 마칠 수 있다.
3. 이용 자격이 있는(`GRANTED`) 계정을 시험 계정과 대조한다.
4. 모르는 계정은 자격을 회수한다. 이 사유로 회수한 계정은 공개할 때 다시 부여할 수 있게 비공개 운영 기록에 따로 적는다. 계정 식별자는 공개 저장소·Jira에 적지 않는다.

- 실행기(`--execute`) 중에는 사람 단계(S4a·S5·S6·S10·S13-C 등)와 S4 브라우저 점검이 PASS가 되지 않는다. HTTP 확인만으로는 S4가 끝나지 않는다. 3~8번까지 끝난 뒤 본 것을 입력 파일에 적고 9번에서 `--merge`로 합칠 때만 PASS가 될 수 있다.

바로 멈출 때: 화면·로그에 토큰이나 인증 코드가 보임, 회수·정지된 계정인데 로그인되거나 연결됨, 해제 뒤에도 도구가 됨, 목록 밖 계정이 해제됨(바로 스위치를 끈다).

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
2. MCP·OAuth는 두 함수의 설명(Description)을 읽는다. 배포 스크립트가 `src=<40자리 SHA>`를 적어 둔다. Identity는 platform-services 배포 기록에서 실제 배포된 커밋을 읽는다.
3. 읽은 값을 입력 파일 `deployedCommits`에 적는다. 시험할 커밋을 그대로 베껴 넣지 않는다.
4. `mcp`·`oauth`·`identity`는 모두 필수다. 다르면 실행기가 불합격으로 멈추고 서버를 호출하지 않는다. 읽지 못했으면 실행 안 함으로 멈춘다.

배포 명령과 승인 경계는 여기서 다시 쓰지 않는다. 기존 문서를 따른다.

- MCP 서버: `server/deploy/README.md`의 "MCP OAuth 설정 배포"
- OAuth 서버: `server/deploy/OAUTH-LAMBDA.md` 5절(설정 이름)·6절(실행과 Owner 승인 전 확인)

설정, 앞 실행 결과, 합치기 입력 중 어디서든 셋 중 하나가 빠지거나 다르면 결과를 합치지 않는다. 웹 화면도 배포 기록으로 확인한다. 설정 `targetCommits`에 이름을 더 적으면 실행기가 함께 대조한다.

**Identity 시작 조건.** 이 시험은 이메일 인증 때 이용 자격을 주는 Identity가 배포된 뒤에만 의미가 있다(Owner 결정 2026-12-22, RPL-446 코멘트 12389). platform-services 배포 기록에서 그 변경이 들어간 커밋인지 확인한다. 옛 버전이면 인증 직후 로그인(S4)이 권한 없음으로 불합격한다. 이때 운영자가 자격을 줘서 통과시키지 않는다. 실행기는 시험 중 다른 곳에서 한 운영자 부여를 알아낼 수 없으므로, 일반 흐름의 계정에는 부여 명령을 쓰지 않는다.

## 2. 켜져 있어야 하는 것

| 무엇 | 없으면 | 확인 방법 |
|---|---|---|
| MCP 로그인 `OAUTH_MCP_AUTH=on` | 전체 중단 | 실행기 S0 |
| 공개 가입·이메일 발송 (Identity). 시험 동안만 연다 | S1·S3 진행 불가 | 가입 화면에서 제출이 된다 |
| 인증 때 이용 자격 부여 (Identity) | S4 불합격, 이후 진행 불가 | 배포된 Identity 커밋 (1절) |
| 회수된 별도 시험 계정 | S13-L·S13-C 실행 안 함, 전체 판정 보류 | 운영자가 회수를 마쳤다고 확인. platform-services 운영자 Runbook |
| 연결 해제: `OAUTH_DISCONNECT_ENABLED=true`, `OAUTH_ORIGIN`, `OAUTH_DISCONNECT_RETURN_URL`, `OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES`(시험 계정만), 웹의 해제 버튼. S4 뒤에 켠다 | S4a·S10 실행 안 함 | `/connect`의 버튼이 "연결 해제 시작"이다 |
| 연결 해제 (Identity): `PLATFORM_IDENTITY_DISCONNECT_ENABLED=true` | S10 실행 안 함 | 기본은 꺼짐이다. 웹 버튼만 보고는 알 수 없다. 근거: platform-services `docs/runbooks/dev-ai-auth-config.md` |
| ChatGPT 클라이언트: Identity 동의 목록에 먼저 등록, 그다음 `OAUTH_CHATGPT_CLIENT_ID`, ChatGPT 쪽 앱 등록 | S5c·S6c·S10b·S10c 실행 안 함 | `OAUTH-LAMBDA.md` 5절 "ChatGPT 연결 배포 순서" |
| 운영자 권한 회수 명령 (RPL-611) | S11 실행 안 함 | platform-services 운영자 Runbook |

- **시험 중 가입이 열려 있는 것은 불합격이 아니다.** 끝나면 닫는다. 일반 사용자는 이메일 인증을 마치면 운영자 승인 없이 로그인하고 MCP를 쓴다. 지켜야 할 것은 "인증 전에는 로그인되지 않는다"와 "이용 자격이 회수됐거나 정지된 계정은 로그인·연결되지 않는다"이다.
- 연결 해제를 시험 계정으로만 제한하는 것은 **연결 해제 기능을 누가 쓸 수 있는지**의 제한이다. 이용 자격(로그인·MCP 이용)과는 별개다.
- 주의: `oauth-lambda-deploy.sh`의 연결 해제 스위치 규칙은 아래와 같다. 자세한 규칙과 예외는 `OAUTH-LAMBDA.md` 5절을 따른다.
  - 유지: `OAUTH_DISCONNECT_ENABLED`를 주지 않으면 함수의 기존 상태(켜짐 또는 꺼짐)를 유지한다. 새 함수는 꺼짐이다. 기존 값을 읽거나 해석할 수 없으면 배포를 중단한다.
  - 끄기: `OAUTH_DISCONNECT_ENABLED=false`를 명시한다.
  - 켜기: `OAUTH_DISCONNECT_ENABLED=true`와 `OAUTH_ORIGIN`, `OAUTH_DISCONNECT_RETURN_URL`, `OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES`를 함께 준다. 꺼짐에서 켤 때는 `OAUTH_DISCONNECT_ACTIVATION_CONFIRM=backlink-pass-owner-approved`도 필요하다. 이 값은 사람의 확인 표시일 뿐이다. 먼저 백링크 점검 PASS 기록과 Owner 승인 등 켜기 전 조건을 모두 갖춘다.
  - 확인: 다시 배포했으면 배포 로그의 "연결 해제 스위치" 줄에서 바뀌기 전후 상태를 본다.

## 3. 필수 단계

### 가입과 로그인

| 단계 | 하는 일 | 합격 | 불합격 |
|---|---|---|---|
| V0 | 배포된 SHA 대조 | MCP·OAuth·Identity 모두 같다 | 하나라도 다르다 |
| S0 | `alpha-smoke.mjs`를 켜짐 기대값으로 실행 | 전부 통과 | 하나라도 실패. S1을 시작하지 않는다 |
| S1 | 가입 요청 | 접수됨. 토큰·쿠키 없음 | 5xx, 가입만으로 세션 발급 |
| S2 | 인증 전 로그인 | 거부, 토큰 없음 | 토큰 발급, 5xx |
| S3 | 인증 메일을 요청한 뒤, 실제 메일의 코드로 인증 | 요청이 202로 접수되고 메일이 온다. 요청·인증 모두 토큰 없음 | 메일 없음, 요청 응답에 세션이나 코드 필드, 코드가 화면·응답에 노출 |
| S3a | 틀린·이미 쓴·만료된·다른 계정의 코드 제출 | 모두 거부, 계정 상태 그대로 | 하나라도 인증됨 |
| **S4** | **인증 직후 로그인. 운영자는 아무것도 하지 않는다** | 성공. refresh 쿠키가 `HttpOnly`·`Secure`·`SameSite`. access는 브라우저 저장소에 없음(직접 확인) | 권한 없음 등으로 거부, 속성 누락, access가 저장소에 남음 |

S2의 거부 사유는 계정 존재를 드러내지 않으려고 "미인증"이라고 따로 알려 주지 않을 수 있다. 거부됐고 토큰이 없으면 합격이다.

**인증 메일은 가입으로 나가지 않는다.** 가입 API(S1)는 메일을 보내지 않는다. 인증 메일은 인증 메일 요청(`verifyRequest`, 설정 `requests.verifyRequest`)에서만 나간다. 실행기는 S2 뒤, S3의 코드 입력 전에 이 요청을 보낸다. 웹 `/beta/verify-email`이 가입 뒤 이 요청을 자동으로 보내는 수정은 별도 작업 중이므로, 이 시험은 웹 화면의 요청에 기대지 않는다.

### S4a. 시험 계정 등록과 목록 밖 계정의 해제 거부

연결 해제는 허용 목록에 있는 계정만 처리한다. 시험 계정은 가입해야 생기므로 목록 등록은 S1~S4 **뒤에** 한다.

1. S1~S4를 끝낸다.
2. 운영자가 시험 계정의 해시를 만들어 `OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES`에 등록하고 OAuth를 재배포한다. 커밋은 그대로 둔다. 만드는 법, 켜기 전 조건, Owner 승인은 [`OAUTH-LAMBDA.md`](OAUTH-LAMBDA.md) 5절 "연결 해제 켜기 전 조건"과 "연결 해제 허용 계정"을 따른다. `all`은 쓰지 않는다.
3. 점검 기록에 새 **설정 버전 번호**(1부터 올리는 정수)를 적는다. 재배포할 때마다 새 번호를 쓴다. 해시와 계정 ID는 점검 기록·입력·결과 어디에도 적지 않는다.
4. 목록 밖 정상 계정으로 로그인해 웹에서 연결 해제를 시도한다.
5. 이어서 S5부터 S10과 토큰 단계까지 같은 배포에서 한다.

| 단계 | 합격 | 불합격 |
|---|---|---|
| S4a | 서버 로그에 `disconnect_account_not_allowed`가 있고 해제 기록·동의·Grant 쓰기가 0건 | 해제가 처리되거나 쓰기가 생김. 바로 스위치를 끈다 |

- 화면의 503만으로는 합격이 아니다. 저장소 장애도 같은 503이다.
- 로그나 쓰기 0건을 확인할 권한이 없으면 실행 안 함으로 남긴다.

### Claude 연결과 웹 세션

| 단계 | 하는 일 | 합격 | 불합격 |
|---|---|---|---|
| S5 | S4와 같은 계정으로, 운영자 승인 없이 Claude에서 연결 → 로그인 → 동의 | 앱에 연결됨 + 도구 목록 | 동의 없이 연결, 연결 표시 없음, 승인을 요구함 |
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
- S5a·S7-M·S8-M·S8a-M·S8b·S10a는 MCP 토큰 원문이 있어야 한다. **Claude 앱에서는 토큰을 볼 수 없으므로 실행기의 `--token-steps`로 따로 실행한다**([5절](#5-실행기-사용법)). 실행하지 못하면 실행 안 함으로 남기고, 로컬 시험(`server/test/oauth-*.test.mjs`) 통과를 대신 적지 않는다.

### S10. Dev AI에서 Claude 연결 해제

두 가지를 따로 판정한다. **둘 다 합격이어야 S10이 합격이다.** 결과의 `parts`에 각각 나온다.

| 판정 | 뜻 | 근거 |
|---|---|---|
| 접근 차단 (`accessBlocked`) | 해제 직전에는 되던 도구가 해제 뒤 앱에서 안 된다 | 사람이 앱에서 본 것 (`observed`) |
| 해제 증명 (`disconnectProof`) | 시험한 그 연결이 이번 해제로 폐기됐다 | 저장된 기록을 해제 전후로 읽은 값 |

- 접근 차단만으로는 이유를 알 수 없다(만료·장애일 수도 있다). 해제 증명만으로는 앱에서 막혔는지 알 수 없다.
- 두 판정 모두 access와 refresh 중 무엇이 거부됐는지는 구분하지 않는다. 토큰이 즉시 무효가 된다고 말하는 근거로 쓰지 않는다.

순서

1. 운영자가 아래 읽기 명령을 준비한다(함수 정의와 변수 입력까지).
2. Claude에서 도구가 되는 것을 확인한다. **마지막 연결·갱신 뒤 30분 안에 한다.** 넘으면 단순 만료와 구분되지 않는다.
3. 바로 `before`를 실행한다.
4. `date +%s`로 시작 시각(`startedAt`)을 적고, 웹 `/connect` → "연결 해제 시작" → 로그인 → "완료"를 확인한다. 완료를 본 시각(`completedAt`)도 적는다.
5. 1분 안에 Claude에서 도구를 다시 쓴다. 실패하고 다시 연결을 요구해야 한다. 결과가 나오면 `status`를 `FAIL`로, `accessDenied`는 `false`로 적고 6번도 이어서 한다. 해제 증명은 따로 판정돼 `parts`에 남는다.
6. `after`를 실행한다. **그 전에 다시 연결하지 않는다.** 다시 연결하면 새 연결이 살아 있어 증명이 되지 않는다.
7. `before`·`after`가 출력한 값과 두 시각을 입력 파일의 `disconnectProof`에 옮긴다.

읽기 명령 (bash, `aws`·`jq` 필요). `get-item`과 `query`만 쓴다. 계정·연결 식별자는 셸 변수에만 두고, 화면에는 개수·참거짓·시각만 나온다. 오류 원문에는 계정 번호가 들어갈 수 있어 오류 종류만 보여 준다. 결과 파일·메모·PR에 식별자를 적지 않는다. 끝나면 셸을 닫는다.

- 혼자 쓰는 기기에서 실행한다. 식별자가 `aws` 실행 인자로 넘어가 같은 기기의 다른 사용자에게 보일 수 있다. AWS CLI의 `cli_history`는 꺼 둔다.
- 새 시험 계정을 쓴다. 이전 연결이나 해제 기록이 섞이지 않는다.

```bash
# 값은 화면에 나오지 않게 입력한다. 동의 테이블을 따로 두지 않았으면 두 테이블 이름이 같다.
read -rsp "accountId: " ACCOUNT_ID; echo; read -rsp "clientId: " CLIENT_ID; echo
read -rp "토큰 테이블: " TOKEN_TABLE; read -rp "동의 테이블: " CONSENT_TABLE

error_kind() { # 오류 원문 대신 알려진 종류 이름만 낸다
  local kind
  kind=$(grep -oE '\((AccessDeniedException|ValidationException|ResourceNotFoundException|ExpiredTokenException|UnrecognizedClientException|ThrottlingException|ProvisionedThroughputExceededException)\)' | head -n 1 | tr -d '()')
  echo "${kind:-기타}"
}
ddb() { # aws dynamodb 읽기. 실패하면 오류 종류만 보여 준다.
  local kind
  { kind=$(aws dynamodb "$@" --output json 2>&1 >&3 3>&- | error_kind; exit "${PIPESTATUS[0]}"); } 3>&1 && return 0
  echo "오류 종류: $kind" >&2
  return 1
}
get() { # 테이블 키 속성목록(쉼표). 속성 이름은 예약어일 수 있어 모두 #이름으로 바꾼다. 읽기 실패는 "없음"과 구분해 실패로 끝낸다.
  local out names
  names=$(jq -nc --arg a "$3" '$a | split(",") | map({("#" + .): .}) | add') || return 1
  out=$(ddb get-item --consistent-read --table-name "$1" --key "$(jq -nc --arg p "$2" '{pk:{S:$p}}')" --projection-expression "#${3//,/,#}" --expression-attribute-names "$names") || return 1
  [ -n "$out" ] && printf '%s' "$out" || printf '{}'
}
scan_grants() { # CONSENT, LIVE(살아 있는 연결 수), LIVE_ID를 채운다
  local g ids row
  CONSENT=$(get "$CONSENT_TABLE" "Consent#$ACCOUNT_ID#$CLIENT_ID" "grantIds,disconnectId,disconnectedAt") || return 1
  ids=$(jq -r '.Item.grantIds.SS[]?' <<<"$CONSENT") || return 1
  LIVE=0; LIVE_ID=
  for g in $ids; do
    row=$(get "$TOKEN_TABLE" "Grant#$g" "pk,revoked") || return 1
    if jq -e '.Item != null and .Item.revoked == null' <<<"$row" >/dev/null; then LIVE=$((LIVE + 1)); LIVE_ID=$g; fi
  done
}
unused_tokens() { # 연결 하나의 쓰지 않은 토큰 기록 수. 이미 쓴 refresh 기록은 해제 뒤에도 남는 것이 정상이라 세지 않는다.
  local pks pk row n=0
  pks=$(ddb query --table-name "$TOKEN_TABLE" --index-name grantId-index --key-condition-expression "#grantId = :g" --expression-attribute-names '{"#grantId":"grantId","#pk":"pk"}' --expression-attribute-values "$(jq -nc --arg g "$1" '{":g":{S:$g}}')" --projection-expression "#pk") || return 1
  pks=$(jq -r '.Items[]?.pk.S | select(startswith("AccessToken#") or startswith("RefreshToken#"))' <<<"$pks") || return 1
  for pk in $pks; do
    row=$(get "$TOKEN_TABLE" "$pk" "pk,consumed") || return 1
    if jq -e '.Item != null and .Item.consumed == null' <<<"$row" >/dev/null; then n=$((n + 1)); fi
  done
  echo "$n"
}
before() {
  local n
  GRANT_ID=; OLD_DISCONNECT=
  scan_grants || { echo "읽기 실패"; return 1; }
  [ "$LIVE" -eq 1 ] || { echo "살아 있는 연결 수: $LIVE (1이어야 한다)"; return 1; }
  GRANT_ID=$LIVE_ID; OLD_DISCONNECT=$(jq -r '.Item.disconnectId.S // ""' <<<"$CONSENT")
  n=$(unused_tokens "$GRANT_ID") || { echo "읽기 실패"; GRANT_ID=; return 1; }
  jq -n --argjson n "$n" --argjson t "$(date +%s)" '{liveGrantsBefore: 1, unusedTokensBefore: $n, readBeforeAt: $t}'
}
after() {
  local n t row
  [ -n "$GRANT_ID" ] || { echo "before를 먼저 실행한다"; return 1; }
  t=$(date +%s)
  scan_grants && row=$(get "$TOKEN_TABLE" "Grant#$GRANT_ID" "pk,revoked,consentedAt") && n=$(unused_tokens "$GRANT_ID") || { echo "읽기 실패"; return 1; }
  jq -n --argjson c "$CONSENT" --argjson r "$row" --argjson live "$LIVE" --argjson n "$n" --argjson t "$t" --arg g "$GRANT_ID" --arg old "$OLD_DISCONNECT" '{
    liveGrantsAfter: $live, unusedTokensAfter: $n,
    sameGrantAfter: ($r.Item != null and (($c.Item.grantIds.SS // []) | index($g)) != null),
    grantRevokedAfter: ($r.Item.revoked.BOOL == true),
    disconnectIdChanged: (($c.Item.disconnectId.S // "") as $d | $d != "" and $d != $old),
    readAfterAt: $t,
    grantConsentedAt: ($r.Item.consentedAt.N // "0" | tonumber),
    recordedDisconnectAt: ($c.Item.disconnectedAt.N // "0" | tonumber)}'
}
```

해제 증명의 판정 (실행기 `judgeDisconnectProof`)

- 합격: 해제 전에 살아 있는 연결이 1개였고, 같은 연결에 폐기 표식이 생겼고, 새 해제 작업 기록(`disconnectId`)이 생겼고, 그 시각이 시작과 완료 사이(시계 차이 10초 허용)이고, 쓰지 않은 토큰 기록이 0건이다.
- 불합격: "완료" 뒤에 읽었는데 그 연결에 폐기 표식이 없다.
- 실행 안 함: 값이 빠졌거나, 시각 순서가 맞지 않거나, 다른 연결이거나, 새 해제 작업 기록이 없거나, 토큰 기록이 남아 있다. 토큰 기록은 정리가 늦을 수 있으므로 잠시 뒤 `after`를 다시 실행한다.
- 폐기 표식만으로는 사용자 해제인지 알 수 없다. 재사용 감지나 계정 차단도 같은 표식을 쓴다. 새 `disconnectId`는 해제 처리에서만 생긴다.
- 저장된 `disconnectedAt`은 해제 처리 시각에 10초를 더한 값이다. 실행기가 10초를 빼고 비교하므로 읽은 값을 그대로 적는다. 연결 기록 자체에는 폐기 시각이 없다.
- 연결 기록은 발급 뒤 약 90일이 지나면 지워질 수 있고, 다음 해제는 `disconnectId`와 `disconnectedAt`을 덮어쓴다. 그래서 시험 직후에 읽는다.
- 해제 처리가 `before`와 시작 사이에 다른 이유로 이미 폐기된 연결을 다시 처리한 경우는 이 값으로 구분하지 못한다. 도구 성공 확인, `before`, 시작을 이어서 한다.
- **읽기 권한은 확인되지 않았다.** 두 테이블의 `GetItem`과 `grantId-index`의 `Query`가 모두 있어야 한다. 이 저장소에는 이 읽기를 허용한 운영자 역할의 근거가 없다. "읽기 실패"가 나오면 해제 증명은 실행 안 함으로 남긴다. 오류 종류가 `AccessDeniedException`일 때만 운영 세션에 권한을 요청한다. 그 밖의 종류는 권한 문제가 아니므로 테이블 이름·로그인 만료·명령을 먼저 확인한다. 이 시험을 위해 권한을 직접 바꾸지 않는다.

- 503은 거부로 세지 않는다. 저장소 장애일 수 있다.
- "미완료"가 뜨면 해제가 확정되지 않은 것이다. 합격이 아니며 "다시 시도"로 끝낸다.
- 해제 전에 이미 검사를 지난 요청 하나는 끝까지 처리될 수 있다. "완료" 뒤에 새로 보낸 요청으로 판정한다.
- **Claude 설정에서 커넥터만 지우는 것은 이 단계가 아니다.** 그 동작이 서버의 연결 기록까지 폐기하는지는 확인되지 않았다. 앱 삭제만 하고 합격으로 적지 않는다.

### S10a. `/revoke`로 refresh 1개만 폐기

S10과 기대값이 다르다. 표준(RFC 7009)에 따라 제시한 refresh 하나만 폐기하고 연결 기록은 남긴다.

- 합격: `/revoke` 200, 그 refresh는 `invalid_grant`, 이미 발급된 access는 자기 만료(최대 30분)까지만 되고 그 뒤 401.
- 불합격: 폐기한 refresh로 갱신됨, 만료 뒤에도 access가 됨, MCP 주소의 `/revoke`가 404가 아님.

### S13. 이용 자격이 회수됐거나 정지된 계정의 거부

일반 사용자는 승인 없이 쓰므로, 이용 자격이 없는 계정의 접근 거부는 이 단계에서만 확인된다. **필수다.** 준비하지 못하면 실행 안 함으로 남기고 전체 판정은 보류다. 합격으로 바꿔 적지 않는다.

| 단계 | 하는 일 | 합격 | 불합격 |
|---|---|---|---|
| S13-L | 회수·정지된 계정으로 로그인 (실행기 자동) | "권한 없음" 오류로 거부, 토큰 없음 | 로그인됨 |
| S13-C | 같은 계정으로 Claude 연결 시도 (사람) | 이용 자격이 없다는 안내에서 멈추고 앱은 연결되지 않음 | 연결되거나 도구 목록이 보임 |

준비

1. 일반 흐름과 **다른** 시험 계정을 만들고 이메일 인증과 로그인까지 되는 것을 확인한다(`workedBeforeBlock`).
2. 운영자가 platform-services 운영자 Runbook의 승인된 절차로 그 계정의 자격을 회수한다(`revoke`). 정지는 아직 승인된 절차가 없으므로 회수를 쓴다. 회수할 권한이 없으면 여기서 멈추고 실행 안 함으로 남긴다.
3. 실행용 입력의 `blockedAccount`에 그 계정과 상태 `revoked`를 적는다. `suspended`는 정지 절차가 생긴 뒤에만 쓴다. 준비하지 못했으면 `blockedAccount`를 지운다.

- S13-C는 새 브라우저 프로필에서 한다. 일반 흐름의 로그인이 남아 있으면 그 계정으로 연결돼 잘못된 불합격이 나온다.
- 일반 흐름의 계정을 적으면 실행기가 실행 안 함으로 처리한다.
- "권한 없음"이 아닌 다른 거부(비밀번호 틀림 등)와 서버 장애는 회수·정지 때문이라는 증거가 아니다. 실행 안 함으로 남는다.
- 계정이 실제로 회수됐는지는 실행기가 확인하지 못한다. 상태는 운영자 신고값이며 결과에 `accountStateReportedByOperator`, `source: auto+manual`로 남는다.
- 확인한 상태(회수 또는 정지)만 검증된 것이다. 하나를 확인하고 둘 다 확인했다고 적지 않는다.
- 이미 연결해 쓰던 계정이 회수 직후 막히는지는 S11(선택)이다. S13은 새 로그인과 새 연결의 거부다.

## 4. 선택 단계 (전제가 있을 때만)

전제가 없으면 실행 안 함으로 남긴다. 필수 범위(Claude) 판정은 막지 않지만, **ChatGPT나 사용 중 권한 회수(S11)가 검증됐다고 말할 수 없다.** 실행해서 불합격이면 전체 판정도 보류다.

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

실행기 `server/deploy/scripts/open-beta-e2e.mjs`는 웹 로그인 쪽(V0~S4, S7-W, S8-W, S9a, S9)과 회수·정지 계정의 로그인 거부(S13-L)를 자동으로 확인한다. Claude·ChatGPT 화면은 사람이 보고 적는다.

```
# 1) 계획만 보기 (기본). 네트워크를 쓰지 않는다. 종료 코드는 항상 1이다.
node server/deploy/scripts/open-beta-e2e.mjs --config <설정.json>

# 2) 실제 실행. 터미널에서 직접 실행한다(중간에 인증 코드와 실제 메일인지를 묻는다).
node server/deploy/scripts/open-beta-e2e.mjs --config <설정.json> --execute --inputs <입력.json> > <결과.json>

# 2-1) MCP 토큰 단계(S5a·S7-M·S8-M·S8a-M·S8b·S10a). S10을 끝낸 뒤 터미널에서 직접 실행한다.
node server/deploy/scripts/open-beta-e2e.mjs --token-steps <결과.json> --config <설정.json> --execute --inputs <입력.json> > <새 결과.json>

# 3) 사람 단계를 적은 뒤 합치기. 네트워크를 쓰지 않는다.
node server/deploy/scripts/open-beta-e2e.mjs --merge <결과.json> --inputs <입력.json>
```

- 시험 계정은 실행할 때마다 새로 만든다. 이미 인증을 마친 계정이면 S2가 불합격(로그인 성공)으로 나온다. S2 증거는 "계정이 새것이라는 전제"에서만 뜻이 있다.
- 설정·입력·결과 파일은 저장소 밖에 두고 커밋하지 않는다. 비밀번호가 든 입력 파일은 본인만 읽게 만든다(`umask 077` 또는 `chmod 600`). 실행기는 그룹·기타 읽기 권한이 있으면 읽지 않고 멈춘다. 시험 뒤 지운다.

MCP 토큰 단계 (`--token-steps`)

- 설정 파일에 `mcpOAuthClientId`를 적는다. OAuth 서버의 `OAUTH_CLIENT_ID`와 같은 기존 Claude용 공개 클라이언트 식별자이며 비밀값이 아니다. 없으면 이 단계만 실행 안 함이다.
- 입력 파일에 `oauthConfigVersion`이 있어야 한다. S4a·S5를 한 배포의 번호와 같아야 한다. 연결 해제 스위치를 끄기 전에 끝낸다.
- 앞 결과와 설정의 커밋·주소가 같아야 한다. 다시 배포해 커밋이 바뀌었으면 `--execute`부터 새로 한다.
- 새 브라우저 프로필에서 claude.ai 접속을 막는다. 막지 않으면 페이지가 바뀌어 복귀 주소를 읽지 못할 수 있다.
- 화면에 나온 주소를 열어 시험 계정으로 로그인·동의한다. 열리지 않는 claude.ai 페이지의 주소 전체를 60초 안에 붙여 넣는다. 입력은 화면에 나오지 않는다. 로그인은 최소 3번이다.
- S10a는 access 만료까지 약 30분 기다린다. 창을 닫으면 이번 실행 결과가 사라진다.
- 끝나면 시험용 브라우저 프로필과 클립보드를 지운다. 이어지는 `--merge`에는 새 결과 파일을 쓴다.

설정 파일. Identity 값은 platform-services `DevAiAuthController`·`DevAiRefreshCookie`와 대조해 채운다. 실행기에는 기본값이 없다.

```
{
  "identityOrigin": "<Identity Origin, https>",
  "feOrigin": "<웹 Origin>",
  "allowedHosts": ["<Identity 호스트>", "<웹 호스트>", "<MCP 호스트>", "<OAuth 호스트>"],
  "targetCommits": { "mcp": "<40자리 SHA>", "oauth": "<40자리 SHA>", "identity": "<40자리 SHA>" },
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
  "alpha": { "mcpUrl": "<MCP 주소>", "oauthUrl": "<OAuth 주소>", "expectFlag": "on" },
  "mcpOAuthClientId": "<Claude용 공개 클라이언트 식별자>"
}
```

입력 파일. `loginId`·`email`·`password`는 환경변수 `OBE_LOGIN_ID`·`OBE_EMAIL`·`OBE_PASSWORD`로 줘도 된다. 입력 파일은 두 종류다. 실행할 때와 합칠 때 쓰는 내용이 다르다.

실행용 입력(`--execute --inputs`). 토큰 단계 전에 `oauthConfigVersion`(번호)을 더한다. `manual`은 넣지 않는다. 사람 단계는 실행 중에 PASS가 되지 않는다.

```
{
  "loginId": "...", "email": "...", "password": "...",
  "blockedAccount": { "loginId": "...", "password": "...", "state": "revoked" },
  "deployedCommits": { "mcp": "<함수 설명에서 읽은 SHA>", "oauth": "<함수 설명에서 읽은 SHA>", "identity": "<배포 기록에서 읽은 SHA>" },
  "prerequisites": { "disconnectEnabled": false, "chatgptClientRegistered": false, "operatorRevokeCli": false, "blockedAccountReady": false }
}
```

합치기용 입력(`--merge <결과.json> --inputs`). `oauthConfigVersion`에는 합치기 직전 점검 기록의 번호를, 각 단계의 `configVersion`에는 그 단계를 할 때의 번호를 적는다. 하나라도 다르거나 없으면 그 단계는 실행 안 함이고, 앞 결과의 번호와 다르면 합치지 않는다. 실행 뒤 Claude 앱 등에서 직접 본 것만 바꾼다. 안 본 것은 `NOT_RUN`과 `false`로 그대로 둔다. `deployedCommits`는 합치기 직전에 함수 설명과 배포 기록에서 다시 읽는다. 없거나 일부만 있거나 앞 실행과 다르면 합치지 않는다.

```
{
  "loginId": "...", "email": "...", "password": "...",
  "blockedAccount": { "loginId": "...", "password": "...", "state": "revoked" },
  "deployedCommits": { "mcp": "<함수 설명에서 읽은 SHA>", "oauth": "<함수 설명에서 읽은 SHA>", "identity": "<배포 기록에서 읽은 SHA>" },
  "oauthConfigVersion": null,
  "prerequisites": { "disconnectEnabled": false, "chatgptClientRegistered": false, "operatorRevokeCli": false, "blockedAccountReady": false },
  "manual": {
    "S4": { "status": "NOT_RUN", "note": "", "observed": { "accessNotInBrowserStorage": false } },
    "S4a": { "status": "NOT_RUN", "note": "", "configVersion": null, "observed": { "separateAccountUsed": false, "notAllowedLogSeen": false, "noWritesConfirmed": false } },
    "S5": { "status": "NOT_RUN", "note": "", "configVersion": null, "observed": { "appConnected": false, "toolsListed": false } },
    "S6": { "status": "NOT_RUN", "note": "", "configVersion": null, "observed": { "toolResultSeen": false } },
    "S13-C": { "status": "NOT_RUN", "note": "", "configVersion": null, "observed": { "separateAccountUsed": false, "workedBeforeBlock": false, "accessDeniedShown": false, "appNotConnected": false } },
    "S10": { "status": "NOT_RUN", "note": "", "configVersion": null, "observed": { "toolWorkedJustBefore": false, "completedShown": false, "accessDenied": false },
      "disconnectProof": { "liveGrantsBefore": null, "unusedTokensBefore": null, "readBeforeAt": null, "startedAt": null, "completedAt": null,
        "liveGrantsAfter": null, "unusedTokensAfter": null, "sameGrantAfter": null, "grantRevokedAfter": null, "disconnectIdChanged": null,
        "readAfterAt": null, "grantConsentedAt": null, "recordedDisconnectAt": null } }
  }
}
```

- 본 단계는 `status`를 `PASS`로, 본 항목은 `observed`를 `true`로 바꾼다. `disconnectEnabled`는 Identity와 OAuth 두 스위치를 모두 확인했을 때만 `true`다.
- 실제 메일 확인은 입력 파일이 아니라 실행 중 질문으로 받는다. 인증 코드를 입력하면 "실제 수신함의 메일로 받았습니까?"를 묻는다. `yes`만 서약으로 보고, 엔터(기본 아니오)면 코드를 제출하지 않고 S3은 실행 안 함이다.
- 단계마다 필요한 `observed` 이름은 계획 출력의 `observe`에 나온다. 하나라도 `true`가 아니면 실행 안 함으로 남는다. 관찰 항목이 정의되지 않은 사람 단계는 메모만으로 PASS가 되지 않는다.
- `blockedAccountReady`는 회수·정지된 별도 계정을 실제로 준비했을 때만 `true`다. `false`면 S13-C는 실행 안 함이다.
- 결과 파일에는 형식 이름(`format`)이 있다. 운영자 승인 단계가 있던 옛 결과 파일에는 합치거나 토큰 단계를 붙일 수 없다. `--execute`부터 새로 한다.
- 합칠 때마다 입력 파일의 `manual` 전체를 다시 읽는다. 앞서 적은 단계를 지우지 않는다.
- 입력 파일은 본인만 읽게 만든다(`chmod 600`). 넓은 권한이면 실행기가 읽지 않고 멈춘다.

안전 규칙

- 토큰·쿠키·인증 코드·비밀번호·아이디·이메일은 출력하지 않는다. 메모에 이메일이나 긴 값이 있으면 메모 전체를 가린다. **메모에 아이디나 계정 ID를 적지 않는다.** 짧은 아이디는 입력 파일의 `loginId`·`blockedAccount`에 있는 값만 가려진다.
- 사람이 적은 합격은 `PASS_manual`로 따로 센다. 실행기가 검증한 값이 아니다.
- 자동 단계를 사람 입력으로 합격시킬 수 없다. 모의 서버 결과는 항상 보류(HOLD)다.
- 요청은 설정한 Identity·웹·MCP·OAuth 주소로만 나간다. 대상 호스트는 설정의 `allowedHosts`에 적힌 것만 허용하고, 목록에 없으면 설정 검사에서 멈춘다.

## 6. 판정과 기록

- 필수 단계가 모두 합격이면 `verdict`가 `PASS`, 아니면 `HOLD`다. `PASS`도 출시 승인이 아니다. 출시는 Owner가 정한다.
- MCP 토큰 원문이 필요한 단계를 실행하지 못하면 결과는 `HOLD`로 남는다. 이 단계를 어떻게 실행할지, 또는 남은 위험으로 받아들일지는 Owner가 정한다.
- 운영 기록에 시험한 커밋, OAuth 설정 버전 번호, 실행 시각, `stages` 세 값, 단계별 결과, 실행 안 함의 이유를 적는다.
- S4a·S13-L·S13-C 중 하나라도 실행하지 못하면 일반 흐름이 모두 합격이어도 `HOLD`다.
- 남은 막힘(현재): S10의 해제 증명은 저장된 기록으로 판정할 수 있지만, 운영자가 두 테이블을 읽을 권한이 있는지는 확인되지 않았다. 읽지 못하면 접근 차단이 합격이어도 S10과 `stages.activated.disconnect`는 `NOT_RUN`이다.
- S10·S10c는 `/token` 갱신 거부를 직접 확인하지 않는다. 합격이어도 결과의 `notVerified`에 남는다. 간접 근거는 "연결이 폐기되고 쓰지 않은 refresh 기록이 0건이면 갱신은 `invalid_grant`로 거부된다"이며, 이것은 가짜 저장소 시험으로만 확인했다. 실제 DEV에서 확인한 것으로 적지 않는다.
- 이 시험은 CI가 아니다. PR에는 결과 요약만 남긴다.
