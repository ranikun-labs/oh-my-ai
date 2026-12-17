# Dev AI V0.1 Open Beta 실제 DEV E2E 시나리오 (RPL-547)

이 문서는 Dev AI V0.1 Open Beta 출시 판정에 쓸 실제 DEV E2E 시나리오를 정의한다.
Private Beta(운영자 승인·초대) 흐름은 `server/deploy/alpha-e2e.md`를 본다.

- 상태: **정의 문서다. 이 문서 작성 시점에 실행한 시나리오는 0건이다.** 모든 결과는 NOT_RUN이다.
- 목적: 누구나 가입 → 이메일 인증 → 로그인 → Claude MCP 연결 → 도구 호출 → 토큰 회전 → 로그아웃·연결 해제 → 회수 후 거부까지 DEV에서 실제로 도는지 관측한다.
- 이 문서는 기능을 켜지 않는다. 기능 플래그, 계약 발효, DEV 인프라 적용은 이 문서 밖의 선행 Gate다(0절).

## 0. 판정 규칙

### PASS의 조건

PASS는 **실제 DEV 대상에서 실행한 결과를 관측값으로 기록했을 때만** 쓴다. 다음은 PASS가 아니다.

- 테스트 0건 실행, skip, 조건 미충족으로 건너뜀.
- 정적 검사·코드 읽기로 "동작할 것"이라고 추론한 것.
- 모의(`page.route` 등 가짜 응답), 로컬 목(mock) 서버 결과.
- DEV 시험 Adapter(인증 코드를 화면·응답·로그로 바로 보여주는 경로)를 거친 인증.
- 자동 smoke의 읽기 전용 PASS만으로 대신하는 것(S0은 시작 조건일 뿐이다).

필수 시나리오(S0~S12, S3a·S5a·S5b·S7-W·S7-M·S8a·S8b·S9a·S10a 포함)가 **전부 실제 PASS**여야 출시 판정이 된다. UNKNOWN으로 남은 항목이 있으면 출시 판정을 하지 않는다. 하나라도 FAIL·BLOCKED·NOT_RUN이면 출시하지 않는다.

### 표기

| 표기 | 뜻 |
|---|---|
| PASS | DEV 실행 관측값이 기대 결과와 일치한다. |
| FAIL | 관측값이 기대 결과와 다르다. 증거를 남기고 멈춘다. |
| BLOCKED | 앞 단계가 FAIL이거나 선행 Gate가 충족되지 않아 진행할 수 없다. |
| NOT_RUN | 실행하지 않았다. 이유를 함께 적는다. |

### 증거 규칙

- 증거는 시각, HTTP 상태 코드, 오류 코드, 요청 ID, 항목 존재 여부만 남긴다.
- 토큰 원문, 인증 코드, 비밀번호, 쿠키 값, 인가 코드는 어디에도 적지 않는다. 보이면 즉시 중단하고 운영 세션에 알린다.
- 이메일 주소·계정 번호·AWS 계정 ID는 적지 않는다. 자리표시자(`<TEST_ACCOUNT_REF>`, `<TEST_EMAIL_REF>`)만 쓴다. 실제 값은 운영 기록에만 둔다.

## 1. 선행 Gate (실행 시작 전 모두 충족)

| # | Gate | 확인 방법 | 상태 |
|---|---|---|---|
| G-1 | 계약 #119 발효 (Identity 가입·인증·회전·회수 계약) | 연결 docs 레포 spec의 발효 표시와 발효 날짜 | NOT_RUN (미확인) |
| G-2 | DEV 인프라 apply 완료 (Identity·Gateway·OAuth·MCP) | 대상 저장소 CD 실행 기록의 DEV apply 성공 | NOT_RUN (미확인) |
| G-3 | `iss`·`aud` 값 확정 (DEV, 서비스별) | 계약 spec과 배포 설정이 같은 값인지 대조. 값 자체는 적지 않고 일치 여부만 기록 | NOT_RUN (미확인) |
| G-4 | 기능 플래그 상태 확인 (`OAUTH_MCP_AUTH` 등) | `alpha-smoke.mjs`를 `ALPHA_EXPECT_FLAG=on`으로 실행 (S0) | NOT_RUN |
| G-5 | DEV 코드 발송 Adapter가 PROD에서 쓰이지 않음을 확인 | (a) PROD 설정 파일에 Adapter 키가 없는지 대조, (b) PROD 배포물에 Adapter 코드가 없는지 빌드 산출물로 확인, (c) 시험: PROD 설정 값을 넣었을 때 기동이 실패하는지 확인하고 기록. 계약 근거 조항은 확인 전 UNKNOWN | NOT_RUN (미확인) |
| G-6 | 실제 SES 발신 경로 준비 (S3 1회 전용) | 발신 도메인 검증 상태와 테스트 수신함 준비. 발송 허용 범위 확인 | NOT_RUN (미확인) |
| G-7 | 테스트 계정 준비 (실제 개인 이메일 금지, 전용 수신함) | 테스트 전용 수신함 1개와 자리표시자 식별자 | NOT_RUN |
| G-8 | FE 연동 값 ON (DEV 대상 프로젝트, 모의 금지) | FE 설정에서 DEV API 주소가 실제 DEV를 가리키고 page.route 모의가 없는지 확인 | NOT_RUN (미확인) |
| G-9 | Dev AI 경로 CORS credentials 허용 여부 결정 | 계약 §4.9 CORS credentials 항목(작성자 제안, Owner 확인 전 활성화 금지) 기준 Owner 결정이 필요한 미결 항목이다. 허용하면 허용 Origin은 `DEV_AI_FE_ORIGIN` 하나로 고정(wildcard 금지). 결정 전까지 S9a는 BLOCKED | NOT_RUN (Owner 미결) |

- G-1~G-3 중 하나라도 미충족이면 **모든 시나리오는 BLOCKED**로 적고 실행하지 않는다.
- G-9가 미결이면 S4(쿠키 전달)와 S9a(CORS·CSRF)는 BLOCKED로 적는다.
- 현재 기준 상태: 계약 발효, DEV apply, 플래그, FE 연동 값이 확인되지 않았다. 실행 가능 여부는 확인 전까지 알 수 없다.

## 2. 시나리오

각 시나리오는 **전제 → 절차 → 기대 결과 → 증거 → 실패 판정** 순서다.
앞 시나리오가 FAIL이면 뒤 시나리오는 BLOCKED로 적는다. 단, 독립 시나리오(S12 회귀)는 별도 판정할 수 있다.

### S0. 자동 점검 ON (시작 조건)

- 전제: G-2 충족, 플래그 설정이 ON이다.
- 절차: `ALPHA_MCP_URL=<MCP_URL> ALPHA_OAUTH_URL=<AUTH_URL> ALPHA_EXPECT_FLAG=on node server/deploy/alpha-smoke.mjs`
- 기대 결과: 모든 항목 PASS (exit 0). NOT_RUN은 `ALPHA_OAUTH_URL` 누락일 때만 나온다.
- 증거: 항목별 PASS/FAIL 표.
- 실패 판정: 하나라도 FAIL이면 S1 이후를 시작하지 않는다.

### S1. 가입 요청

- 전제: S0 PASS, 테스트 계정 준비(G-7).
- 절차: 가입 화면에서 `<TEST_EMAIL_REF>`로 가입 요청을 제출한다.
- 기대 결과: 접수 완료 화면이 뜬다. 계정은 **미인증** 상태로 저장된다. 인증 메일 발송 요청이 한 번 기록된다.
- 증거: 요청 시각, 응답 상태 코드, 계정 상태 값(미인증) 존재 여부.
- 실패 판정: 가입 응답 5xx, 미인증 상태 없이 바로 활성화, 중복 계정 생성이면 FAIL.

### S2. 인증 전 거부

- 전제: S1 PASS, 계정이 미인증 상태다.
- 절차: 인증하지 않은 상태에서 (a) 로그인 (b) MCP 연결 시작을 시도한다.
- 기대 결과: 두 경우 모두 거부된다. 거부 사유는 "미인증"을 뜻하는 오류 코드다. 토큰은 발급되지 않는다.
- 증거: 각 요청의 상태 코드와 오류 코드, 토큰 발급 여부(없음).
- 실패 판정: 둘 중 하나라도 토큰이 발급되면 FAIL. 이 경우 S3 이후는 BLOCKED.

### S3. 실제 SES 이메일 인증 (1회)

- 전제: G-5·G-6 충족. **이 시나리오만 실제 SES 발송 경로를 쓴다.** DEV 시험 Adapter(코드를 응답·화면에 노출하는 경로)는 쓰지 않는다.
- 사전 점검(PROD 불가 확인, G-5와 같은 항목): (a) PROD 설정 파일에 Adapter 키가 없다, (b) PROD 배포물에 Adapter 코드가 없다, (c) PROD 설정 값을 넣은 시험 기동이 실패한다. 셋 중 하나라도 확인 못 하면 S3은 BLOCKED다.
- 절차:
  1. 테스트 수신함에서 인증 메일을 받는다(SES 발송 확인).
  2. 메일의 인증 링크 또는 코드를 제출한다.
  3. 별도 수동 승인 없이 계정이 GRANTED(활성)로 바뀌는지 확인한다.
- 기대 결과: 메일이 도착하고 링크·코드는 1회만 유효하다. 제출 후 계정이 자동으로 활성화된다(사람의 승인 단계 없음).
- 증거: SES 메시지 ID(메시지 본문·수신 주소 제외), 수신 시각, 제출 응답 코드, 계정 상태 전환 시각.
- 실패 판정: 메일 미도착, 링크 재사용이 성공, 수동 승인 없이 활성화되지 않음, 인증 코드가 응답·로그에 노출됨 중 하나면 FAIL.

### S3a. 이메일 가로채기·잘못된 코드 거부

- 전제: S3 PASS 후 별도 테스트 계정 1개(또는 만료 코드 재사용 시험).
- 절차: (a) 잘못된 코드 (b) 이미 사용한 코드 재사용 (c) 만료된 코드 (d) 다른 계정의 코드를 각각 제출한다.
- 기대 결과: 네 경우 모두 거부되고 계정 상태는 바뀌지 않는다.
- 증거: 각 시도의 상태 코드와 오류 코드, 계정 상태(변경 없음).
- 실패 판정: 하나라도 활성화되면 FAIL (보안 경계 위반으로 취급, 출시 차단).

### S4. 로그인 (쿠키 refresh, 메모리 access)

- 전제: S3 PASS (활성 계정).
- 절차:
  1. 로그인한다.
  2. 응답 헤더에서 refresh 쿠키 속성을 확인한다.
  3. 개발자 도구에서 access 토큰 저장 위치를 확인한다(localStorage·sessionStorage·쿠키에 없어야 함).
  4. API 호출이 `Authorization: Bearer` 헤더로 access를 보내는지 확인한다.
  5. 페이지를 새로고침하고, refresh 쿠키로 access가 복구되는지 확인한다.
- 기대 결과: refresh 쿠키는 `HttpOnly`, `Secure`, SameSite 정책 준수. access 토큰은 메모리에만 있고 Bearer로 전송된다. 새로고침 뒤 refresh로 access가 복구된다.
- 증거: Set-Cookie 속성 이름 목록(값 제외), 저장소 검사 결과(항목 없음), 요청 헤더 존재 여부(값 제외).
- 실패 판정: refresh가 JS에서 읽힘, `Secure` 누락, access가 저장소에 남음, Bearer 아님 중 하나면 FAIL.

### S5. Claude MCP OAuth 연결

- 전제: S4 PASS. 플래그 ON. 동의 확정 API(G2, `POST /api/v1/auth/dev-ai/consent/confirm`)와 동의 확인 토큰(G4, `POST /api/v1/auth/dev-ai/consent/token`)은 계약 §10.2 #116 통합 블록을 따른다. G2 처리 순서: (1) Bearer 인증과 `accountId`·`jti` 확인 → (2) `account_status = ACTIVE`·`devAiAccess = GRANTED` 확인 → (2-a) 시계 검사 1차 → (3) G4 토큰 검증과 원자 1회 소비 → (3-a) 시계 검사 2차 → (4) 핸드오프 PutItem. 오류 표: 400·401·403·410·503·500(§10.2 #116 G2 오류 표). 실행 전 해당 절과 대조한다.
- 절차:
  1. Claude 앱에서 커넥터 연결을 시작한다.
  2. 로그인 후 동의 화면에서 승인한다.
  3. Claude로 복귀해 연결 완료 표시를 확인한다.
- 기대 결과: 동의 없이 인가 코드가 발급되지 않는다. 승인 후 연결 완료, 도구 목록 표시. PKCE(S256) 검사를 통과한다.
- 증거: `/authorize`·`/token` 상태 코드, 연결 완료 시각, 도구 목록 개수(이름 제외 가능).
- 실패 판정: 동의 없이 코드 발급, PKCE 우회, 연결 완료 표시 없음이면 FAIL.

### S5a. 변조 access 토큰 거부

- 전제: S5 PASS, 연결된 grant의 access 토큰 사본을 쓴다(사본은 시험 후 폐기).
- 절차: access 토큰의 서명 또는 payload 일부를 변조해 `/mcp`를 호출한다.
- 기대 결과: 거부된다. 변조된 토큰으로 도구 목록이나 호출이 되지 않는다. 거부 상태 코드와 오류 코드는 계약 확인 후 기재한다. 계약에서 확인되지 않으면 UNKNOWN으로 기록하고 "거부됨" 자체만 판정한다.
- 증거: 상태 코드, 오류 코드(또는 UNKNOWN), 토큰 원문 없음.
- 실패 판정: 200 또는 도구 응답이 나오면 FAIL (출시 차단).

### S5b. 토큰 갱신 후 재시작 유지

- 전제: S5 PASS.
- 절차: access 만료 후 Claude 앱을 종료했다가 다시 실행한다.
- 기대 결과: 연결이 유지되고 갱신된 access로 도구가 호출된다. 재로그인을 요구하지 않는다(refresh가 유효한 경우).
- 증거: 재시작 시각, 호출 상태 코드.
- 실패 판정: 유효한 refresh인데 재로그인을 요구하면 FAIL.

### S6. 도구 호출 1회

- 전제: S5 PASS.
- 절차: Claude에서 도구 1회 호출(`knowledge_resolve` 또는 계약에 정한 읽기 도구).
- 기대 결과: 결과가 돌아오고 오류가 없다.
- 증거: MCP 요청 상태 코드, 도구 오류 코드(없음). 호출 로그에 토큰 원문·인가 코드가 없어야 한다.
- 실패 판정: 호출 실패, 로그에 토큰·인가 코드 노출이면 FAIL (즉시 중단).

### S7. refresh 회전 (웹 쿠키 경로와 MCP OAuth 경로를 따로 판정)

S7-W와 S7-M은 같은 규칙을 두 경로에 각각 적용한다. 두 경로의 family 키 공간은 분리되어 있다(계약 §4.8 "MCP 와의 경계").

#### S7-W. 웹 Dev AI refresh (HttpOnly 쿠키)

- 전제: S4 PASS. 쿠키의 refresh를 RT1로 기록한다. G-9 충족.
- 절차: 브라우저가 refresh 엔드포인트를 호출하게 한다(쿠키 자동 전송). 응답 쿠키의 새 값을 RT2로 기록한다.
- 기대 결과: 새 access와 새 RT2가 발급된다. RT1은 이후 쓸 수 없다(회전, grace 없음). 응답에 `Cache-Control: no-store`가 있다.
- 증거: 응답 상태 코드, Set-Cookie 속성 이름(값 제외), `Cache-Control` 값.
- 실패 판정: 회전되지 않거나 RT1이 계속 통과하면 FAIL.

#### S7-M. MCP OAuth refresh

- 전제: S5 PASS. MCP 발급 RT를 M1으로 기록한다.
- 절차: `/token`에 `grant_type=refresh_token`으로 M1을 보낸다. 응답의 새 RT M2를 기록한다.
- 기대 결과: 새 access와 M2가 발급된다. M1은 이후 쓸 수 없다(회전, grace 없음).
- 증거: 응답 상태 코드, 새 RT 발급 여부(값 제외).
- 실패 판정: M1이 계속 통과하면 FAIL.

### S8. 재사용 감지 시 family 폐기 (경로별)

#### S8-W. 웹 경로 재사용

- 전제: S7-W PASS. RT1(사용됨)과 RT2(유효)를 보유한다.
- 절차: RT1을 다시 refresh 엔드포인트에 보낸 뒤, RT2로 refresh를 시도한다.
- 기대 결과: RT1 재사용은 거부된다(계약 §4.8 "재사용과 동시 패자"). 같은 family의 RT2도 거부된다(family 전체 폐기). access의 즉시 거부 여부는 계약 확인 전 UNKNOWN으로 기록한다.
- 증거: 각 요청의 상태 코드와 오류 코드, family 폐기 기록 존재 여부(항목 존재만).
- 실패 판정: RT2가 통과하면 FAIL. RT1 재사용이 성공하면 FAIL.

#### S8-M. MCP 경로 재사용

- 전제: S7-M PASS. M1(사용됨)과 M2(유효)를 보유한다.
- 절차: M1을 `/token`에 보낸 뒤 M2로 refresh를 시도한다.
- 기대 결과: M1 재사용은 `invalid_grant`다. M2도 `invalid_grant`다(family 폐기). access의 즉시 거부 여부는 계약 확인 전 UNKNOWN으로 기록한다.
- 증거: 상태 코드, 오류 코드, family 폐기 기록 존재 여부(항목 존재만).
- 실패 판정: M2가 통과하면 FAIL.

### S8a. 동시 refresh 제출 (경로별)

S8a-W는 웹 경로(계약 §4.8 "재사용과 동시 패자", "판정 불가"), S8a-M은 MCP 경로(계약 §4.3 4·5·6단계)를 각각 판정한다. 두 경로의 판정 규칙을 섞지 않는다.

#### S8a-W. 웹 경로 동시 제출

- 전제: 같은 웹 RT를 가진 시험 grant를 새로 만든다.
- 절차: 같은 RT로 refresh 요청 2개를 동시에 보낸다. 이긴 요청의 새 RT로 한 번 더 refresh한다.
- 기대 결과: 진 요청은 family를 폐기하고 `invalid_grant`다. 이긴 요청의 새 RT로 다시 refresh하면 거부된다(family 폐기). 판정 불가로 재시도 가능한 `503`(`temporarily_unavailable`)이 나오면 family는 폐기되지 않아야 하고, 재시도 가능 상태를 기록한다.
- 증거: 두 응답의 상태 코드와 오류 코드, 성공 개수, 후속 refresh 응답 코드, 503 발생 여부와 family 폐기 여부(항목 존재만).
- 실패 판정: 성공이 2개 이상이면 FAIL. 진 요청이 성공하거나 후속 refresh가 통과하면 FAIL. 503에서 family가 폐기되면 FAIL.

#### S8a-M. MCP 경로 동시 제출

- 전제: 같은 MCP RT를 가진 시험 grant를 새로 만든다.
- 절차: 같은 RT로 `/token` 요청 2개를 동시에 보낸다. 이긴 요청의 새 RT로 한 번 더 refresh한다.
- 기대 결과: 조건부 쓰기에서 진 요청은 grant 폐기 경로를 호출하고 `invalid_grant`를 반환한다(계약 §4.3 6단계). 이긴 요청의 새 RT로 다시 refresh하면 거부된다. 표식 조건 실패나 폐기 진행 중(`revokeRequested`) 상태는 패자 처리가 아니므로 이 시험에서 판정하지 않는다. 판정 불가로 재시도 가능한 `503`이 나오면 grant는 폐기되지 않아야 한다(계약 §4.3 6단계).
- 증거: 두 응답의 상태 코드와 오류 코드, 성공 개수, 후속 refresh 응답 코드, 503 발생 여부와 grant 폐기 여부(항목 존재만).
- 실패 판정: 성공이 2개 이상이면 FAIL. 진 요청이 성공하거나 후속 refresh가 통과하면 FAIL. 503에서 grant가 폐기되면 FAIL.

### S8b. 교차 경로 제출 거부

- 전제: S7-W와 S7-M에서 각각 얻은 RT가 있다.
- 절차: 웹 RT를 MCP `/token`에, MCP RT를 웹 refresh 엔드포인트에 각각 보낸다.
- 기대 결과: 두 경우 모두 거부된다. 다른 경로의 family를 refresh Use Case가 받아들이지 않는다(계약 §4.8 "MCP 와의 경계").
- 증거: 각 요청의 상태 코드와 오류 코드.
- 실패 판정: 어느 한쪽이라도 성공하면 FAIL (출시 차단).

### S9a. CSRF·Origin 거부

- 전제: G-9 충족(CORS credentials 허용 여부 결정). S4 PASS.
- 절차: 웹 refresh와 로그아웃 엔드포인트에 아래 요청을 각각 보낸다.
  1. `Origin`이 `DEV_AI_FE_ORIGIN`과 다른 값
  2. `Origin` 헤더 없음
  3. CSRF 토큰 없음
  4. 허용 Origin이지만 CSRF 토큰이 틀림
- 기대 결과(확정 항목):
  - 1번(다른 Origin)은 거부된다(계약 §4.9: Origin 정확 일치, wildcard 금지).
  - 쿠키는 갱신되지 않고 로그아웃도 실행되지 않는다.
- 미확정 항목(UNKNOWN, 계약 확정 전):
  - 2번(Origin 헤더 없음)의 거부 여부는 계약 §4.9의 작성자 제안 문구다. 확정 전에는 UNKNOWN으로 기록하고 FAIL로 단정하지 않는다.
  - 3번(CSRF 토큰 없음)과 4번(허용 Origin이지만 CSRF 토큰 틀림)은 CSRF 확인 방식이 계약에서 미정이다. CSRF 방어가 필수라는 점만 확정이고, 확정 전에는 UNKNOWN으로 기록한다.
- CORS 확인(확정 항목): 응답의 `Access-Control-Allow-Origin`은 `DEV_AI_FE_ORIGIN` 정확 일치 값이고 `*`가 아니다. credentials 허용을 쓰는 경우 `Access-Control-Allow-Credentials`는 허용 Origin 고정과 함께 있어야 한다.
- 응답 확인(확정 항목): refresh·로그아웃 응답에 `Cache-Control: no-store`가 있다.
- 증거: 네 요청의 상태 코드와 오류 코드, CORS 헤더 값(Origin 자체는 자리표시자로 기록), Cache-Control 값.
- 실패 판정: 확정 항목(1번) 요청이 성공하면 FAIL (Origin 경계 위반, 출시 차단). `*` 응답이면 FAIL. Cache-Control 누락이면 FAIL. 2번·3번·4번은 계약 확정 전까지 판정하지 않고 UNKNOWN으로 기록한다.

### S9. 로그아웃

- 전제: S4 PASS (로그인 상태).
- 절차: Identity에서 로그아웃한다.
- 기대 결과: refresh 쿠키가 비워지거나 만료된다. 이후 refresh 요청이 거부된다. access는 메모리에서 제거된다.
- 증거: 로그아웃 응답 상태 코드, 쿠키 만료 속성 존재 여부, 이후 refresh 응답 코드.
- 실패 판정: 로그아웃 후 refresh가 성공하면 FAIL.

### S10. Claude 커넥터 연결 해제

- 전제: S5 PASS.
- 절차: Claude에서 커넥터를 제거한다. 제거가 호출하는 경로(grant 전체 폐기인지)를 먼저 확인한다.
- 기대 결과: 그 grant의 access·refresh 모두 거부된다. `/mcp` 호출이 거부된다.
- 증거: 제거 시각, `/mcp`·`/token` 응답 상태 코드.
- 실패 판정: 제거 후 같은 grant의 호출이 성공하면 FAIL. grant 폐기 경로를 확인하지 못하면 NOT_RUN으로 적고 이유를 남긴다. 추정으로 PASS 처리하지 않는다.

### S10a. `/revoke` 경로 (계약 발효 후에만)

- 전제: G-1 발효 확인. 발효 전이면 NOT_RUN.
- 절차: RT 1개를 OAuth `/revoke`에 보낸다(RFC 7009 방식).
- 기대 결과: `/revoke`는 200을 돌려준다. 그 RT로 refresh하면 `invalid_grant`다. 같은 grant의 access가 만료 전에 통과하는지는 계약 §10.2.d 범위 조항으로 판정하고, 확인 전에는 UNKNOWN으로 적는다.
- 증거: `/revoke` 응답 상태 코드, refresh 오류 코드, access 만료 뒤 `/mcp` 상태 코드.
- 실패 판정: 계약이 확인된 뒤 그 기대와 다르면 FAIL. 계약 확인 전에는 판정하지 않고 UNKNOWN으로 기록한다. `/revoke`가 MCP 주소에서 200이면 FAIL (OAuth 주소에만 있어야 한다).

### S11. 회수 후 로그인·refresh 거부

- 전제: 사용자가 Identity에서 회수(REVOKE)를 실행한 상태. 회수 경로가 계약에 있어야 한다.
- 절차: (a) 로그인 (b) 회수 전 발급받은 RT로 refresh를 시도한다.
- 기대 결과: 로그인은 거부된다. refresh는 거부된다. 회수 전 access는 계약 시점에 거부된다.
- 증거: 각 응답 상태 코드, 오류 코드, 회수 시각.
- 실패 판정: 회수 후 로그인 또는 refresh가 성공하면 FAIL.

### S12. Carelog·Finance 로그아웃 회귀

- 전제: S9 PASS와 별개로, Finance와 Carelog 각각에 로그인한 상태.
- 절차: 두 서비스 각각에서 로그아웃한 뒤, 로그아웃 전 access로 두 서비스 API를 호출한다.
- 기대 결과: Gateway의 blacklist가 유지되어 두 서비스 모두 거부된다(Gateway 블랙리스트 보존).
- 증거: 서비스별 호출 상태 코드, 블랙리스트 적용 여부(항목 존재만).
- 실패 판정: 어느 한 서비스라도 로그아웃 후 호출이 성공하면 FAIL.

## 3. 출시 판정

- 출시 가능: S0~S12(S3a·S5a·S5b·S8a·S10a 포함) 전부 실제 DEV에서 PASS, 선행 Gate G-1~G-9 충족.
- 출시 보류: 하나라도 FAIL·BLOCKED·NOT_RUN. 보류 사유와 실패 단계를 적는다.
- 이 문서 작성 시점의 판정: **출시 판정 불가(전 시나리오 NOT_RUN).**

## 4. 보고 형식

| 항목 | 기록 |
|---|---|
| 시나리오 ID | S0~S12 |
| 판정 | PASS / FAIL / BLOCKED / NOT_RUN |
| 실행 시각 | 시작·종료 |
| 증거 | 상태 코드, 오류 코드, 요청 ID, 항목 존재 여부 (값 제외) |
| NOT_RUN 사유 | 필수 |
| 실패 시 확인 위치 | 로그 위치만 적는다 (값 제외) |

- 이 문서의 결과는 운영 기록에 남긴다. PR에는 절차와 자동 점검 결과만 남긴다.
- 자동 smoke(S0)는 CI가 아니다.

## 5. 실행기 (`server/deploy/scripts/open-beta-e2e.mjs`)

위 시나리오 중 HTTP로 판정할 수 있는 단계를 대신 호출하는 실행기다. **실행기를 만든 것이 E2E를 실행한 것이 아니다.** 이 문서 작성 시점에 실제 DEV 실행은 0건이고 모든 결과는 NOT_RUN이다.

### 무엇을 하나

| 단계 | 실행기 처리 |
|---|---|
| S0 | 설정에 `alpha`가 있으면 `alpha-smoke.mjs`를 호출. smoke 성공은 시작 조건일 뿐 다른 단계를 PASS로 만들지 않는다 |
| S1, S2, S4, S7-W, S8-W, S9 | 자동 호출·판정 |
| S3 | 인증 코드는 사람이 입력한다(프롬프트 또는 입력 파일 `code`). 입력 파일에 `sesRealPathConfirmed: true`(실제 SES 경로·시험 Adapter 아님을 사람이 확인)가 없으면 NOT_RUN |
| S4 | HTTP 속성(쿠키 HttpOnly·Secure·SameSite, 응답의 access)만 자동 확인. access 저장 위치(브라우저 점검)는 `manual.S4`(PASS + note 필수)가 없으면 NOT_RUN |
| S9a | 확정 항목(다른 Origin 거부)만 관측한다. 2~4번은 계약 미확정(UNKNOWN)이라 이 단계는 PASS가 될 수 없고 NOT_RUN으로 남는다 |
| 나머지(S3a, S5, S5a, S5b, S6, S7-M, S8-M, S8a, S8b, S10, S10a, S11, S12) | 사람·Claude 앱·타 서비스 단계. `manual.<단계>` 입력(PASS/FAIL + note)이 없으면 NOT_RUN. manual 값은 `source: manual`로 표시되고 실행기가 검증한 것이 아니다 |

### 사용

```
# 1) dry-run (기본). 네트워크를 호출하지 않고 요청 계획만 출력한다. 종료 코드는 항상 1.
node server/deploy/scripts/open-beta-e2e.mjs --config <설정.json>

# 2) 실제 실행. --execute 와 설정의 identityOrigin(https)이 모두 있어야 한다.
OBE_EMAIL=<TEST_EMAIL_REF의 실제 값> OBE_PASSWORD=<테스트 비밀번호> \
  node server/deploy/scripts/open-beta-e2e.mjs --config <설정.json> --execute [--inputs <입력.json>]
```

설정 파일(커밋하지 않는다. 기본값이 없으므로 모든 값을 계약·배포 설정에서 가져와 채운다):

```
{
  "identityOrigin": "<Identity Origin, https>",
  "feOrigin": "<DEV_AI_FE_ORIGIN>",
  "accessTokenPath": "<응답 본문의 access 필드 점 경로>",
  "errorCodeField": "<응답 본문의 오류 코드 필드>",
  "refreshCookieName": "<refresh 쿠키 이름>",
  "requests": {
    "signup": { "method": "...", "path": "...", "okStatus": [..], "body": { "email": "${email}", "password": "${password}" } },
    "verify": { ... "${code}" 사용 }, "login": { ... }, "refresh": { ... }, "logout": { ... }
  },
  "alpha": { "mcpUrl": "<MCP_URL>", "oauthUrl": "<AUTH_URL>", "expectFlag": "on" }
}
```

입력 파일(선택, 커밋하지 않는다): `{ "email", "password", "code", "sesRealPathConfirmed", "manual": { "<단계>": { "status": "PASS|FAIL", "note": "..." } } }`

### 안전 규칙

- 경로·본문 필드·기대 상태·Origin은 설정으로만 받는다. 실행기에 계약 값의 기본값이 없다. 계약 §4.9·§10.2 확정 전에는 설정을 채우지 않는다(채우는 값이 곧 가정이다).
- 출력은 단계별 PASS/FAIL/NOT_RUN, 상태 코드, 오류 코드, 쿠키 속성 이름뿐이다. 토큰·쿠키·인증 코드·비밀번호·이메일은 출력하지 않고, 출력 직전 값 일치 마스킹도 한 번 더 한다.
- 앞 단계가 FAIL이면 뒤 단계(manual 입력 포함)는 `NOT_RUN (BLOCKED: <단계> FAIL)`이다. S0이 PASS가 아니면 S1부터 `BLOCKED: S0 PASS 아님`이라 호출하지 않는다.
- 결과 집계는 자동 PASS(`PASS_auto`)와 운영자 서약 PASS(`PASS_manual`, S4의 브라우저 점검 포함)를 나눠 보여 주고, 서약이 섞인 PASS는 verdictReason에 건수를 적는다.
- 설정 경로는 `\`, `%2f`, `%5c`, `//`, 공백을 거부하고, 요청 직전에 해석된 URL이 설정 Origin과 같은지 다시 확인한다.
- 인증 코드 프롬프트는 TTY에서 입력을 되울리지 않지만 환경에 따라 보일 수 있으므로 입력 파일 사용을 권장한다.
- 출시 판정은 모든 필수 단계가 PASS일 때만 PASS이고, 아니면 HOLD다. `identityOrigin`이 loopback(모의 서버)이면 항상 HOLD다.
- 자동 우회(인증 코드 자동 취득, 시험 Adapter 사용)는 하지 않는다.
